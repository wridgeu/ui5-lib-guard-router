/**
 * Outcome of a navigation after the guard pipeline settles.
 *
 * Registered as a UI5 enum via `library.ts` so that it is discoverable
 * through `sap.ui.base.DataType.getType()`. Application code can import
 * the value object directly.
 *
 * @enum {string}
 * @namespace ui5.guard.router
 * @since 1.2.0
 */
const NavigationOutcome: {
	/** Navigation was allowed and the target route activated. @since 1.2.0 */
	readonly Committed: "committed";
	/** Navigation was allowed, but no route matched; UI5 continued with bypassed handling. @since 1.3.0 */
	readonly Bypassed: "bypassed";
	/** A guard blocked navigation, or the hash changer refused the hash change; the previous route remains active. @since 1.2.0 */
	readonly Blocked: "blocked";
	/** A guard redirected navigation to a different route, or to the route that is displayed, which then does not match again. @since 1.2.0 */
	readonly Redirected: "redirected";
	/** Navigation was cancelled before settling (superseded, stopped, or destroyed). @since 1.2.0 */
	readonly Cancelled: "cancelled";
	/** A guard threw or rejected, a redirect target had no valid hash, or applying the decision failed; the previous route remains active. @since 1.4.0 */
	readonly Error: "error";
} = Object.freeze({
	Committed: "committed",
	Bypassed: "bypassed",
	Blocked: "blocked",
	Redirected: "redirected",
	Cancelled: "cancelled",
	Error: "error",
});

type NavigationOutcome = (typeof NavigationOutcome)[keyof typeof NavigationOutcome];

export default NavigationOutcome;
