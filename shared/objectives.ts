export interface Objective {
  id: string;
  label: string;
  unit: "percent" | "milliseconds" | "seconds" | "count";
  direction: "at least" | "at most";
  target: number;
  measured: number | null;
  met: boolean | null;
}

export function objective(id: string, label: string, unit: Objective["unit"], target: number,
  value: number | null, direction: Objective["direction"] = "at most"): Objective {
  const measured = value !== null && Number.isFinite(value) && value >= 0 ? value : null;
  return { id, label, unit, target, measured, direction, met: measured === null ? null :
    direction === "at least" ? measured >= target : measured <= target };
}

export function prometheus(environment: string, objectives: Objective[]) {
  const env = environment.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n");
  const lines: string[] = [];
  for (const o of objectives) {
    const labels = `{environment="${env}",objective="${o.id}",unit="${o.unit}"}`;
    lines.push("apim_objective_target" + labels + " " + o.target);
    lines.push("apim_objective_value" + labels + " " + (o.measured ?? "NaN"));
    lines.push("apim_objective_met" + labels + " " + (o.met === null ? "NaN" : Number(o.met)));
  }
  return lines.join("\n") + "\n";
}
