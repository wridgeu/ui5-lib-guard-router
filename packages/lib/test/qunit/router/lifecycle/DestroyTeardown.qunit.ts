import HashChanger from "sap/ui/core/routing/HashChanger";
import { isPlainObject } from "ui5/guard/router/GuardConfig";
import NavigationOutcome from "ui5/guard/router/NavigationOutcome";
import type { GuardRouter } from "ui5/guard/router/types";
import {
	captureErrorsAsync,
	captureUnhandledRejections,
	captureWarnings,
	flushPromises,
	recordHashChanges,
	routerHooks,
	waitForRoute,
} from "../../testHelpers";

let router: GuardRouter;

const standardHooks = routerHooks(
	(created) => {
		router = created;
	},
	() => router,
);

function hashChangedListeners(hashChanger: HashChanger): number {
	const registry: unknown = Reflect.get(hashChanger, "mEventRegistry");
	const listeners = isPlainObject(registry) ? registry.hashChanged : undefined;
	return Array.isArray(listeners) ? listeners.length : 0;
}

QUnit.module("Router - Teardown and destroy safety", standardHooks);

QUnit.test("stop() on a destroyed router does nothing", async function (assert: Assert) {
	router.initialize();
	await waitForRoute(router, "home");
	router.navTo("protected");
	await waitForRoute(router, "protected");
	router.destroy();

	const warnings = captureWarnings(() => {
		assert.strictEqual(router.stop(), router, "returns the router without throwing");
	});

	assert.deepEqual(warnings, [], "logs no warning");
	const settled = await router.navigationSettled();
	assert.strictEqual(settled.route, "protected", "preserves the last committed route after destroy()");
	assert.strictEqual(settled.hash, "protected", "preserves the last committed hash after destroy()");
});

for (const outcome of ["block", "allow", "reject"] as const) {
	QUnit.test(
		`destroy() while an async parse() guard is pending aborts it and ignores late ${outcome}`,
		async function (assert: Assert) {
			const pending = Promise.withResolvers<boolean>();
			let capturedSignal: AbortSignal | undefined;
			router.addRouteGuard("protected", (context) => {
				capturedSignal = context.signal;
				return pending.promise;
			});
			router.initialize();
			await waitForRoute(router, "home");

			let postDestroyEvents = 0;
			router.attachNavigationSettled(() => {
				postDestroyEvents++;
			});

			HashChanger.getInstance().setHash("protected");
			assert.ok(capturedSignal && !capturedSignal.aborted, "guard signal is active before destroy()");

			const settledPromise = router.navigationSettled();
			router.destroy();

			assert.ok(capturedSignal!.aborted, "destroy() aborts the in-flight guard signal");
			assert.strictEqual(
				(await settledPromise).status,
				NavigationOutcome.Cancelled,
				"pending parse() navigation settles as Cancelled",
			);

			const recorder = recordHashChanges();
			let errors: unknown[] = [];
			const unhandled = await captureUnhandledRejections(async () => {
				errors = await captureErrorsAsync(async () => {
					if (outcome === "reject") pending.reject(new Error("Late guard failure"));
					else pending.resolve(outcome === "allow");
					await flushPromises();
				});
			});
			recorder.stop();

			assert.deepEqual(errors, [], "late settlement logs no error");
			assert.deepEqual(unhandled, [], "late settlement produces no unhandled rejection");
			assert.deepEqual(recorder.hashes, [], "late settlement does not restore or change the hash");
			assert.strictEqual(postDestroyEvents, 0, "late settlement fires no navigationSettled event");
			assert.deepEqual(
				await router.navigationSettled(),
				{ status: NavigationOutcome.Committed, route: "home", hash: "" },
				"late settlement does not mutate committed route/hash state",
			);
		},
	);
}

for (const action of ["stop", "destroy"] as const) {
	QUnit.test(
		`calling ${action}() from an earlier hashChanged listener does not throw or re-attach _onRootHashChanged`,
		async function (assert: Assert) {
			const hashChanger = HashChanger.getInstance();
			const baseline = hashChangedListeners(hashChanger);
			let triggerTeardown = false;
			const earlierListener = (): void => {
				if (!triggerTeardown) return;
				triggerTeardown = false;
				if (action === "destroy") router.destroy();
				else router.stop();
			};
			hashChanger.attachEvent("hashChanged", earlierListener);
			try {
				router.initialize();
				await waitForRoute(router, "home");

				triggerTeardown = true;
				hashChanger.setHash("protected");
				await flushPromises();

				// Only earlierListener should remain attached; neither _onHashReported nor _onRootHashChanged may leak.
				assert.strictEqual(
					hashChangedListeners(hashChanger),
					baseline + 1,
					`${action}() inside hashChanged leaves no leaked HashChanger listeners`,
				);
			} finally {
				hashChanger.detachEvent("hashChanged", earlierListener);
			}
		},
	);
}
