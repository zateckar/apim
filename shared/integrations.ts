export const QUALITY_ACTIONS = {
  ownership: "Assign an application member",
  documentation: "Add a description or documentation link",
  contract: "Release a revision to the fleet",
  policy: "Review and configure the effective policy",
  reliability: "Investigate recent server errors",
  operations: "Configure a route and backend",
  lifecycle: "Review retirement or replacement",
  consumers: "Include the resource in an active product",
};
export type Check = keyof typeof QUALITY_ACTIONS;

export interface Consumer {
  id: string;
  applicationId: string;
  name: string;
  product: string;
  state: string;
  requests: number | null;
  lastWindow: string | null;
  acknowledged: boolean;
  successorAccess: boolean;
}
export interface Impact {
  consumers: Consumer[];
  truncated: boolean;
  since: string;
  notice: { id: string; successorId: string; name: string; targetDate: string } | null;
}
export interface Integration extends Impact {
  id: string;
  kind: string;
  name: string;
  owner: string;
  publisher: string;
  managed: boolean;
  sourceId: string | null;
  topic: string | null;
  origins: string[];
  references: string[];
  products: string[];
  quality: { passed: number; total: number; findings: Check[]; unknown: Check[] } | null;
}
export interface TopicObservation {
  at: string;
  partitions: number | null;
  existence: "present" | "missing" | "unknown";
  schema: "matches" | "different" | "unknown" | "unconfigured";
  missingGrants: number | null;
  extraGrants: number | null;
}

export interface TopicDependencies {
  simulated: boolean;
  partitions: number;
  certificateUsable: boolean | null;
  observation: TopicObservation | null;
  id: string;
  name: string;
  publisher: string;
  state: string;
  certificate: string | null;
  grants: { name: string; operation: string; state: string }[];
  truncated: boolean;
}
export interface IntegrationPage {
  environment: string;
  checks: Check[];
  resources: Integration[];
  topics: TopicDependencies[];
  more: boolean;
}
