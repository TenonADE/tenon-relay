// 由 pnpm gen 根据 schema/v1 生成，请勿手改。

export type RelayControlMessage =
  | {
      type: "registered";
      stunAddress?: string;
      tier?: RelayTier;
      keyStatus?: "valid" | "disabled" | "exhausted" | "invalid";
      remainingBytes?: number;
      renewsAt?: number;
    }
  | {
      type: "publicAddress";
      address: string;
    }
  | {
      type: "incoming";
      connectionId: string;
      channel?: "signal" | "ordinary" | "full";
    };
export type RelayTier = "ordinary" | "full";
