export interface FactoryPlan {
  from: number;
  to: number;
  label: string;
}

export interface FactoryEvidence {
  from: number;
  to: number;
  kind: "reference" | "finding" | "reported" | "verified";
  sourceRunId: number;
  targetRunId: number;
  findingId?: number;
}

export interface FactoryMap {
  plans: FactoryPlan[];
  evidence: FactoryEvidence[];
  truncated: boolean;
}
