/**
 * What a deny rule takes out of service, as the deny-rule list, its dry run and the governance
 * report all carry it.
 *
 * Types only. `control-plane/src/deny-rules.ts` computes it; the Trust and Governance screens render
 * it. Declared here rather than in both, so a field added to the answer is a field the screen is
 * told about.
 */

/** One released route a deny rule is currently taking out of service. */
export interface BlockedRoute {
  resourceId: string;
  resourceName: string;
  applicationId: string;
  environment: string;
  backendUrl: string;
}
