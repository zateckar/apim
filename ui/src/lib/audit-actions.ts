/**
 * A person's name for an audit action code. The code is what the log stores and what a search
 * matches; the name is what somebody reads, and the audit screen shows both (platform-administration,
 * *Make audit events easy to scan*).
 *
 * A code not in the table is named from its own words, so a writer added later shows up readable
 * before anybody remembers to add it here. The table is for the codes whose plain meaning is not
 * the words they are made of.
 */
const NAMES: Record<string, string> = {
  "auth.login": "Signed in",
  "auth.logout": "Signed out",
  "session.revoke": "Sessions ended",
  "user.create": "Person added",
  "application.create": "Application created",
  "application.update": "Application changed",
  "application.delete": "Application deleted",
  "resource.create": "API created",
  "resource.update": "API changed",
  "resource.delete": "API deleted",
  "resource.transfer": "API handed to another application",
  "resource.version": "API version added",
  "resource.generate": "MCP server generated",
  "revision.create": "Revision uploaded",
  "revision.correct": "Revision corrected",
  "revision.prune": "Old revision pruned",
  "route.set": "Route changed",
  "binding.set": "Backend binding changed",
  "policy.set": "Policy set",
  "policy.delete": "Policy removed",
  "release.withdraw": "Release withdrawn",
  "product.create": "Product created",
  "product.members": "Product members changed",
  "product.delete": "Product deleted",
  "subscription.create": "Subscription created",
  "subscription.reveal": "Subscription key shown",
  "subscription.rotate": "Subscription key rotated",
  "subscription.revoke": "Subscription ended",
  "credential.create": "Credential created",
  "credential.rotate": "Credential rotated",
  "credential.delete": "Credential deleted",
  "certificate.upload": "Certificate uploaded",
  "certificate.renew": "Certificate renewed",
  "certificate.delete": "Certificate deleted",
  "instance.mint": "Replica token minted",
  "instance.revoke": "Replica token revoked",
  "gateway.create": "Gateway added",
  "gateway.update": "Gateway changed",
  "gateway.delete": "Gateway removed",
  "playground.call": "Playground request sent",
  "reconcile.apply": "Gateway configuration applied",
  "reconcile.failed": "Gateway configuration failed",
  "reconcile.stale": "Gateway configuration went stale",
  "reconcile.remove": "Gateway configuration removed",
  "kafka.publish": "Kafka topic published",
  "kafka.configure": "Kafka topic configured",
  "kafka.stage": "Kafka topic staged",
  "kafka.delete": "Kafka topic deleted",
  "kafka.subscribe": "Kafka access granted",
  "kafka.revoke": "Kafka access revoked",
  "kafka.produce": "Kafka message produced",
  "kafka.consume": "Kafka messages consumed",
};

export function auditActionLabel(code: string): string {
  const known = NAMES[code];
  if (known) return known;
  const words = code.replace(/[._-]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}
