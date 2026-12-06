import { CONTROLS, expectControlText, getAppComponentId, waitForComponent } from "../shared/controls";
import { getRuntimeSettlementRevision } from "../shared/models";
import {
	expectAppHashToBe,
	expectInAppNavigationBlocked,
	installDialogHandler,
	loginAndGoToProtectedInFlp,
	navigateCrossAppInFlp,
	navigateToRouteInFlp,
	resetFlpDemo,
	setDirtyStateInFlp,
	waitForHomePageInFlp,
} from "./helpers";

const PEER_APP_ID = "demo.peer";

/**
 * Navigate to another app, confirm the unsaved-data prompt if the launchpad shows one, and
 * wait until the launchpad has loaded the app. Returns whether the launchpad asked.
 */
async function navigateCrossApp(shellHash: string): Promise<boolean> {
	const { record, cleanup } = installDialogHandler(true);
	try {
		await navigateCrossAppInFlp(shellHash);
		return record.called;
	} finally {
		cleanup();
	}
}

/**
 * Non-keep-alive FLP app teardown and restart test.
 *
 * Without `sap-keep-alive`, leaving the demo app for a peer app destroys the UIComponent
 * (running Router.destroy() -> TargetCache.destroy() -> controller onExit() -> Component.exit()
 * -> ManagedObject.deregister()). Reopening the app must recreate the component with the same
 * deterministic FLP ID without a duplicate-ID error, with clean state and working guards.
 */
describe("FLP app teardown and restart (isolated session)", () => {
	before(async () => {
		await resetFlpDemo();
	});

	it("tears down cleanly on cross-app navigation and restarts with the same component ID", async () => {
		await loginAndGoToProtectedInFlp();
		await setDirtyStateInFlp(true);
		const originalComponentId = await getAppComponentId();

		// Leave the dirty demo app for the peer app (user confirms the FLP prompt).
		expect(await navigateCrossApp("peer-display")).toBe(true);
		await waitForComponent(PEER_APP_ID);

		// Navigating back from the clean peer app must NOT trigger the destroyed demo app's dirty provider,
		// and reopening app-preview must recreate the component with the same FLP ID (no duplicate-ID crash).
		expect(await navigateCrossApp("app-preview")).toBe(false);
		await waitForComponent();
		await waitForHomePageInFlp();
		expect(await getAppComponentId()).toBe(originalComponentId);

		// Fresh component state: logged out on Home.
		await expectControlText(CONTROLS.home.authStatus, "Logged Out");
		await expectAppHashToBe("");

		// Enter guard still works on the restarted router (logged out -> redirect to home).
		const redirectRevision = await getRuntimeSettlementRevision();
		await navigateToRouteInFlp("protected");
		await waitForHomePageInFlp({ afterRevision: redirectRevision });
		await expectControlText(CONTROLS.home.settlementStatus, "Redirected");

		// Logging in, navigating to Protected, and blocking via leave guard all work cleanly.
		await loginAndGoToProtectedInFlp();
		await setDirtyStateInFlp(true);
		await expectInAppNavigationBlocked();
	});
});
