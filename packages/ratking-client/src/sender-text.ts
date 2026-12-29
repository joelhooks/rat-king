interface SenderFacts {
  readonly did?: string | undefined;
  readonly from: string;
  readonly label?: string | undefined;
  readonly verified?: boolean | undefined;
}

export const senderNote = ({
  did,
  verified,
}: Pick<SenderFacts, "did" | "verified">) =>
  verified === false ? ` (unverified name; sender ${did ?? "unknown"})` : "";

const NAME_MAX = 64;

export const shownName = ({
  from,
  verified,
}: Pick<SenderFacts, "from" | "verified">) =>
  verified === false && from.length > NAME_MAX
    ? `${from.slice(0, NAME_MAX - 1)}…`
    : from;

export const senderText = (sender: SenderFacts) => {
  const { from, label, verified } = sender;

  return label === undefined || verified === false
    ? `${shownName(sender)}${senderNote(sender)}`
    : `${label} (${from})`;
};

export const viaRouter = ({
  relay,
  threadRouter,
}: {
  readonly relay?: { readonly name: string } | undefined;
  readonly threadRouter?: { readonly name: string } | undefined;
}) => {
  const router = relay?.name ?? threadRouter?.name;

  return router === undefined ? "" : ` · via ${router}`;
};
