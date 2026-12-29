const NOTICE = "📦 record ";

const TYPE_MAX = 128;

const TYPE =
  /^[a-zA-Z][a-zA-Z0-9-]*(?:\.[a-zA-Z0-9][a-zA-Z0-9-]*)+(?:#[a-zA-Z0-9-]+)?$/u;

const isType = (type: string) => type.length <= TYPE_MAX && TYPE.test(type);

export const UNKNOWN_TYPE = "of an unknown type";

export const noticeType = (notice: string): string | undefined => {
  if (!notice.startsWith(NOTICE)) {
    return undefined;
  }

  const [type = ""] = notice.slice(NOTICE.length).split(" ", 1);

  return isType(type) ? type : undefined;
};

export const noticeHead = (type: string, verified: boolean) =>
  `${NOTICE}${verified && isType(type) ? type : UNKNOWN_TYPE}`;
