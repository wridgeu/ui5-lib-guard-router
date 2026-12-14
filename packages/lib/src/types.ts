import type Event from "sap/ui/base/Event";
import type MobileRouter from "sap/m/routing/Router";
import type { ComponentTargetParameters, RouteInfo } from "sap/ui/core/routing/Router";
import type UIComponent from "sap/ui/core/UIComponent";
import type NavigationOutcome from "ui5/guard/router/NavigationOutcome";

/**
 * Redirect target with route name and optional parameters.
 *
 * @since 1.0.1
 */
export interface GuardRedirect {
	/** Route name to redirect to */
	route: string;
	/** Optional route parameters */
	parameters?: ComponentTargetParameters["parameters"];
	/** Optional component target info for nested component routing */
	componentTargetInfo?: Record<string, ComponentTargetParameters>;
}

/**
 * Result of a guard check.
 *
 * Only strict `true` allows navigation. All other values (including truthy
 * non-boolean values) block or redirect. This avoids accidental allow from
 * falsy/truthy coercion.
 *
 * - `true`: Allow navigation to proceed.
 * - `false`: Block navigation. For programmatic `navTo()`, no hash change
 *   or history entry occurs. A step through the browser history (back,
 *   forward) is taken back, which leaves the history as it was. Any other
 *   hash change (URL bar, link) has its history entry replaced with the
 *   previous hash.
 * - `string`: Redirect to this route name. For programmatic `navTo()`, the
 *   guarded hash is never written: the target is, the way the call asked
 *   for (a new history entry unless it passed `bReplace`), so that Back
 *   returns to where the navigation started. A hash change that has reached
 *   the browser has its history entry replaced with the target. A redirect
 *   to the route that is displayed settles as `Redirected` without matching
 *   the route again.
 * - `GuardRedirect`: Redirect with route name, parameters, and optional
 *   component target info. Same history semantics as string redirect.
 *
 * @since 1.0.1
 */
export type GuardResult = boolean | string | GuardRedirect;

/**
 * Context passed to guard functions.
 *
 * @since 1.0.1
 */
export interface GuardContext {
	/**
	 * Target route name (empty string if no route matched / bypassed): the first route that
	 * matches the hash. The guards of greedy routes (`greedy: true`) that match it as well run
	 * after those of this route, with the same context.
	 *
	 * @since 1.0.1
	 */
	toRoute: string;
	/** Raw hash being navigated to @since 1.0.1 */
	toHash: string;
	/**
	 * Parsed route arguments for the target route.
	 * Values are strings (simple parameters) or `Record<string, string>` (nested parameters).
	 * Empty object when the target route has no parameters or no route matched.
	 *
	 * @since 1.0.1
	 */
	toArguments: RouteInfo["arguments"];
	/**
	 * Current route name (empty string on initial navigation): the first route that matches the
	 * current hash. The leave guards of greedy routes that match it as well run after those of
	 * this route, with the same context.
	 *
	 * @since 1.0.1
	 */
	fromRoute: string;
	/** Current hash @since 1.0.1 */
	fromHash: string;
	/**
	 * Abort signal for this navigation. Aborted when a newer navigation
	 * supersedes this one, or when the router is stopped or destroyed.
	 * Pass to `fetch()` or other cancellable APIs to avoid wasted work.
	 *
	 * @since 1.0.1
	 */
	signal: AbortSignal;
	/**
	 * Shared mutable bag for passing data between guards within a single
	 * navigation, including across redirect chain hops. Created fresh per
	 * navigation attempt. The router never reads from or writes to it --
	 * it is purely a carrier for inter-guard communication.
	 *
	 * @since 1.5.0
	 */
	bag: Map<string, unknown>;
	/**
	 * Resolved metadata for the target route (manifest + runtime, frozen).
	 * When `inheritance` is `"pattern-tree"`, includes metadata inherited
	 * from ancestor routes via shallow merge (child values win on conflict).
	 *
	 * @since 1.6.0
	 */
	toMeta: Readonly<Record<string, unknown>>;
	/**
	 * Resolved metadata for the current route (manifest + runtime, frozen).
	 * When `inheritance` is `"pattern-tree"`, includes metadata inherited
	 * from ancestor routes via shallow merge (child values win on conflict).
	 *
	 * @since 1.6.0
	 */
	fromMeta: Readonly<Record<string, unknown>>;
	/**
	 * Component that owns the router. Gives guards without a closure over the
	 * component (e.g. manifest-declared guards) access to its models and services.
	 * `undefined` when the router has no owner.
	 *
	 * @since 1.7.0
	 */
	ownerComponent?: UIComponent;
}

/**
 * A guard function. It can be synchronous or asynchronous.
 *
 * @param context - Navigation context with current/target route info and an `AbortSignal`.
 * @returns `true` to allow, `false` to block, a route name string to redirect,
 * or a {@link GuardRedirect} object for redirect with parameters or nested component targets.
 * Promise-like return values are awaited.
 * @since 1.0.1
 */
export type GuardFn = (context: GuardContext) => GuardResult | PromiseLike<GuardResult>;

/**
 * A leave guard function. It can be synchronous or asynchronous.
 *
 * Leave guards answer the question "can I leave this route?" and return
 * only a boolean. They cannot redirect. Use enter guards for that.
 *
 * @param context - Navigation context with current/target route info and an `AbortSignal`.
 * @returns `true` to allow leaving the current route. Any non-`true` boolean result blocks.
 * Promise-like return values are awaited. Non-boolean runtime values are treated as blocked.
 * @since 1.0.1
 */
export type LeaveGuardFn = (context: GuardContext) => boolean | PromiseLike<boolean>;

/**
 * Configuration object for registering enter and/or leave guards on a route.
 *
 * When passed to `addRouteGuard`, the object form allows registering both
 * guard types in a single call. If neither `beforeEnter` nor `beforeLeave`
 * is provided, an info message is logged and no guards are registered.
 *
 * @since 1.0.1
 */
export interface RouteGuardConfig {
	/** Guard that runs before entering this route */
	beforeEnter?: GuardFn;
	/** Guard that runs before leaving this route */
	beforeLeave?: LeaveGuardFn;
}

/**
 * Policy for registration against unknown route names.
 *
 * - `"ignore"`: Register silently.
 * - `"warn"`: Log a warning and still register (default).
 * - `"throw"`: Throw synchronously; guard is not registered. A manifest guard has no caller
 *   to catch the error, so it is logged instead and the guard is skipped; the router still starts.
 *
 * @since 1.5.0
 */
export type UnknownRouteRegistrationPolicy = "ignore" | "warn" | "throw";

/**
 * Strategy for programmatic `navTo()` guard evaluation.
 *
 * - `"guard"`: Run guards before the hash changes (default).
 * - `"bypass"`: Skip guards for programmatic `navTo()` only.
 * - `"off"`: Disable preflight; `parse()` guards the hash change afterward.
 *
 * @since 1.5.0
 */
export type NavToPreflightMode = "guard" | "bypass" | "off";

/**
 * Strategy for loading manifest-declared guard modules.
 *
 * - `"block"`: Delay `initialize()` until all modules are loaded.
 * - `"lazy"`: Register lazy wrappers that load modules on first use (default).
 *
 * @since 1.5.0
 */
export type GuardLoading = "block" | "lazy";

/**
 * Strategy for inheriting guards and metadata down the URL pattern tree.
 *
 * - `"none"`: Guards and metadata apply only to their declared route (default).
 * - `"pattern-tree"`: Guards propagate to all routes whose URL pattern extends
 *   the declared route's pattern; metadata propagates via shallow merge (child
 *   values override ancestor values on conflict).
 *
 * @since 1.6.0
 */
export type Inheritance = "none" | "pattern-tree";

/**
 * Log level for the router's log component `ui5.guard.router.Router`.
 *
 * Raises the level only: a more verbose level that is set already, e.g. by
 * `sap-ui-log-level`, is kept. The level applies to the whole page, so with
 * several routers the most verbose one wins; `destroy()` does not restore it.
 *
 * @since 1.7.0
 */
export type GuardRouterLogLevel = "error" | "warning" | "info" | "debug";

/**
 * Per-route guard declaration in the manifest.
 *
 * @since 1.5.0
 */
export interface ManifestRouteGuardConfig {
	/**
	 * Enter guard module paths: in dot notation relative to the component namespace, or absolute
	 * with a `module:` prefix. An optional `#export` suffix picks one export of the module.
	 */
	enter?: string[];
	/** Leave guard module paths, in the same forms as `enter`. */
	leave?: string[];
}

/**
 * Guard declarations in the manifest `guardRouter.guards` block.
 *
 * Keys are route names or `"*"` for global guards.
 * Values are either a `string[]` shorthand (enter guards only)
 * or a {@link ManifestRouteGuardConfig} object with `enter` and/or `leave` arrays.
 *
 * @since 1.5.0
 */
export type ManifestGuardConfig = Record<string, string[] | ManifestRouteGuardConfig>;

/**
 * Router-level options for the guard router.
 *
 * Configured manifest-first under `sap.ui5.routing.config.guardRouter`.
 * Defaults: `unknownRouteRegistration: "warn"`, `navToPreflight: "guard"`, `guardLoading: "lazy"`,
 * `inheritance: "none"`.
 *
 * @since 1.5.0
 */
export interface GuardRouterOptions {
	/** Policy for registration against unknown route names. Defaults to `"warn"`. */
	unknownRouteRegistration?: UnknownRouteRegistrationPolicy;
	/** Strategy for evaluating guards on programmatic `navTo()` calls. Defaults to `"guard"`. */
	navToPreflight?: NavToPreflightMode;
	/**
	 * Strategy for loading manifest-declared guard modules. Defaults to `"lazy"`.
	 *
	 * In `"lazy"` mode, a module already cached at `initialize()` has its guards
	 * registered one by one, in order. Otherwise one wrapper at the module's
	 * position loads it on first navigation, runs all of its guards in order and
	 * keeps them for later navigations. Either way the declared order holds.
	 */
	guardLoading?: GuardLoading;
	/** Strategy for inheriting guards and metadata down the URL pattern tree. Defaults to `"none"`. @since 1.6.0 */
	inheritance?: Inheritance;
	/** Log level for the router's log component. Leaves `sap/base/Log` untouched when not set. @since 1.7.0 */
	logLevel?: GuardRouterLogLevel;
	/** Declarative guard declarations indexed by route name or `"*"` for globals. */
	guards?: ManifestGuardConfig;
	/**
	 * Per-route metadata declarations indexed by route name.
	 * Values are arbitrary key-value objects that the router stores but never interprets.
	 * The router exposes these values on `GuardContext` as `toMeta` and `fromMeta`.
	 *
	 * @since 1.6.0
	 */
	routeMeta?: Record<string, Record<string, unknown>>;
}

/**
 * Router constructor config: the standard `sap.m.routing.Router` config
 * (`async`, `controlId`, `viewType`, ...) plus the guard router options.
 *
 * @since 1.7.0
 */
export interface GuardRouterConfig {
	/** Load views and targets asynchronously, as `sap.m.routing.Router` recommends. */
	async?: boolean;
	/** Guard router options, set in the manifest under `sap.ui5.routing.config.guardRouter`. */
	guardRouter?: GuardRouterOptions;
	[key: string]: unknown;
}

/**
 * Per-navigation overrides for programmatic `navTo()` calls.
 *
 * @since 1.5.0
 */
export interface GuardNavToOptions {
	/**
	 * When `true`, skip all guards for this navigation only.
	 * Browser-initiated hash changes still run through `parse()`.
	 */
	skipGuards?: boolean;
}

/**
 * Result of a settled navigation, returned by `navigationSettled()`.
 *
 * @since 1.2.0
 */
export interface NavigationResult {
	/** How the navigation resolved. */
	status: NavigationOutcome;
	/**
	 * Route name associated with the settled state.
	 * Empty string when no route is active or the winning navigation did not match a route
	 * (for example the initial idle state, after `stop()`, or a bypassed navigation).
	 */
	route: string;
	/**
	 * Hash associated with the settled state.
	 * For blocked, error, or cancelled navigations it is the hash the router stayed on (`""` before
	 * the first commit); for committed, bypassed, and redirected navigations it is the hash from the
	 * winning path.
	 */
	hash: string;
	/**
	 * The error that caused the navigation to fail.
	 * Present only when `status` is `NavigationOutcome.Error`.
	 *
	 * @since 1.4.0
	 */
	error?: unknown;
}

/**
 * Event object passed to `attachNavigationSettled` handlers.
 * Parameters are identical to {@link NavigationResult}. The event source is typed as the
 * public {@link GuardRouter} interface.
 *
 * @since 1.3.0
 */
export type Router$NavigationSettledEvent = Event<NavigationResult, GuardRouter>;

/**
 * Public instance shape of the extended Router.
 *
 * Extends `sap.m.routing.Router` with guard management methods.
 * Use this type when casting `getRouter()` in application code.
 *
 * @since 1.0.1
 */
export interface GuardRouter extends MobileRouter {
	/**
	 * Navigate with optional guard-router-specific per-call options.
	 *
	 * @since 1.5.0
	 */
	navTo(routeName: string, parameters?: object, bReplace?: boolean): this;
	navTo(
		routeName: string,
		parameters?: object,
		componentTargetInfo?: Record<string, ComponentTargetParameters>,
		bReplace?: boolean,
	): this;
	navTo(routeName: string, parameters?: object, bReplace?: boolean, options?: GuardNavToOptions): this;
	navTo(
		routeName: string,
		parameters?: object,
		componentTargetInfo?: Record<string, ComponentTargetParameters>,
		bReplace?: boolean,
		options?: GuardNavToOptions,
	): this;

	/**
	 * Register a global guard that runs for every navigation.
	 *
	 * @param guard - Guard function to register. Non-functions are ignored with a warning.
	 * @returns `this` for chaining.
	 * @since 1.0.1
	 */
	addGuard(guard: GuardFn): this;
	/**
	 * Remove a previously registered global guard.
	 *
	 * @param guard - Guard function to remove by reference. Non-functions are ignored with a warning.
	 * @returns `this` for chaining.
	 * @since 1.0.1
	 */
	removeGuard(guard: GuardFn): this;
	/**
	 * Register a guard for a specific route.
	 *
	 * Accepts either an enter guard function or a configuration object with
	 * `beforeEnter` and/or `beforeLeave` guards.
	 *
	 * @param routeName - Route name as defined in `manifest.json`. If the route is unknown, the {@link GuardRouterOptions.unknownRouteRegistration} policy applies (default: warn).
	 * @param guard - Guard function or {@link RouteGuardConfig} object.
	 * @returns `this` for chaining.
	 * @since 1.0.1
	 */
	addRouteGuard(routeName: string, guard: GuardFn | RouteGuardConfig): this;
	/**
	 * Remove a guard from a specific route.
	 *
	 * Accepts the same forms as `addRouteGuard`: a guard function removes an
	 * enter guard, while a configuration object removes `beforeEnter` and/or
	 * `beforeLeave` by reference.
	 *
	 * @param routeName - Route name as defined in `manifest.json`.
	 * @param guard - Guard function or {@link RouteGuardConfig} object to remove by reference.
	 * @returns `this` for chaining.
	 * @since 1.0.1
	 */
	removeRouteGuard(routeName: string, guard: GuardFn | RouteGuardConfig): this;
	/**
	 * Register a leave guard for a specific route.
	 *
	 * Leave guards run when navigating away from the route. They can allow or
	 * block the navigation, but they cannot redirect.
	 *
	 * @param routeName - Route name as defined in `manifest.json`. If the route is unknown, the {@link GuardRouterOptions.unknownRouteRegistration} policy applies (default: warn).
	 * @param guard - Leave guard function to register. Non-functions are ignored with a warning.
	 * @returns `this` for chaining.
	 * @since 1.0.1
	 */
	addLeaveGuard(routeName: string, guard: LeaveGuardFn): this;
	/**
	 * Remove a previously registered leave guard from a specific route.
	 *
	 * @param routeName - Route name as defined in `manifest.json`.
	 * @param guard - Leave guard function to remove by reference. Non-functions are ignored with a warning.
	 * @returns `this` for chaining.
	 * @since 1.0.1
	 */
	removeLeaveGuard(routeName: string, guard: LeaveGuardFn): this;
	/**
	 * Get resolved metadata for a route.
	 *
	 * When `inheritance` is `"pattern-tree"`, the result includes metadata
	 * inherited from ancestor routes (shallow merge, child values win).
	 * The router caches results and clears the cache when {@link setRouteMeta} or `addRoute()` runs.
	 *
	 * @param routeName - Route name as defined in `manifest.json`.
	 * @returns Frozen metadata object, or an empty frozen object for unknown or unconfigured routes.
	 * @since 1.6.0
	 */
	getRouteMeta(routeName: string): Readonly<Record<string, unknown>>;
	/**
	 * Set runtime metadata for a route, replacing any existing runtime metadata.
	 * Does not affect manifest defaults. Runtime values take precedence on read.
	 * Invalidates the resolved-metadata cache so subsequent reads reflect the change.
	 * Subject to the {@link GuardRouterOptions.unknownRouteRegistration} policy.
	 *
	 * @param routeName - Route name as defined in `manifest.json`.
	 * @param meta - Metadata object (must be a plain object). The router stores but never interprets it.
	 * @returns `this` for chaining.
	 * @since 1.6.0
	 */
	setRouteMeta(routeName: string, meta: Record<string, unknown>): this;
	/**
	 * Resolve when the current guard pipeline settles.
	 *
	 * If a navigation is pending, this resolves when that pipeline settles.
	 * If no navigation is pending, this resolves immediately with the most
	 * recent settlement result. Before any navigation has settled, it falls back
	 * to a synthetic `Committed` result derived from the router's current route/hash state.
	 * After `stop()`, that idle fallback reports empty route/hash values until a new navigation settles,
	 * or `initialize(true)` resumes the route.
	 *
	 * @returns Promise that resolves with a {@link NavigationResult} once the pipeline settles.
	 * @since 1.2.0
	 */
	navigationSettled(): Promise<NavigationResult>;
	/**
	 * Attach an event handler for the `navigationSettled` event.
	 *
	 * Fires synchronously after every guard pipeline settlement with
	 * a {@link NavigationResult} payload. Unlike the one-shot
	 * `navigationSettled()` Promise, this event fires for every
	 * navigation outcome without re-registration. It does not fire
	 * for the navigation that `destroy()` cancels.
	 *
	 * @param oData - Application-specific payload passed to the handler as second argument.
	 * @param fnFunction - The function to be called when the event occurs.
	 * @param oListener - Context object to call the event handler with. Defaults to this Router.
	 * @since 1.3.0
	 */
	attachNavigationSettled(
		oData: object,
		fnFunction: (evt: Router$NavigationSettledEvent) => void,
		oListener?: object,
	): this;
	/**
	 * Attach an event handler for the `navigationSettled` event (without custom data).
	 *
	 * @param fnFunction - The function to be called when the event occurs.
	 * @param oListener - Context object to call the event handler with. Defaults to this Router.
	 * @since 1.3.0
	 */
	attachNavigationSettled(fnFunction: (evt: Router$NavigationSettledEvent) => void, oListener?: object): this;
	/**
	 * Detach a previously attached `navigationSettled` event handler.
	 *
	 * The passed parameters must match those used for registration with
	 * {@link #attachNavigationSettled} beforehand.
	 *
	 * @param fnFunction - The handler function to detach.
	 * @param oListener - Context object on which the given function had to be called.
	 * @since 1.3.0
	 */
	detachNavigationSettled(fnFunction: (evt: Router$NavigationSettledEvent) => void, oListener?: object): this;
}
