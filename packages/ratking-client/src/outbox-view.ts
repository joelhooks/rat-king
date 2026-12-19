import * as Option from "effect/Option";

import type { FlushReport, OutboxSummary } from "./outbox.ts";

const plural = (count: number, noun: string) =>
  `${count} ${noun}${count === 1 ? "" : "s"}`;

export const ageText = (ms: number) => {
  const seconds = Math.max(0, Math.floor(ms / 1000));

  if (seconds < 120) {
    return `${seconds}s`;
  }

  const minutes = Math.floor(seconds / 60);

  return minutes < 120
    ? `${minutes}m`
    : `${Math.floor(minutes / 60)}h${minutes % 60}m`;
};

export const outboxNotices = (report: FlushReport): readonly string[] => [
  ...(report.delivered.length > 0
    ? [
        `📮 Rat King outbox delivered ${plural(report.delivered.length, "queued message")}: ${report.delivered
          .map((entry) => `${entry.messageId.slice(0, 8)} to ${entry.to}`)
          .join(", ")}`,
      ]
    : []),
  ...report.failed.map(
    (failure) =>
      `NOT DELIVERED: ${failure.code}. ${failure.reason} (message ${failure.messageId.slice(0, 8)} to ${failure.to === "" ? "unknown" : failure.to}).`
  ),
];

export const outboxLine = (summary: OutboxSummary, now: number) => {
  const parts = [
    ...(summary.queued > 0
      ? [
          `${summary.queued} queued${Option.match(summary.oldestAt, {
            onNone: () => "",
            onSome: (at) => `, oldest ${ageText(now - at)}`,
          })}; they deliver when the mailbox is back`,
        ]
      : []),
    ...(summary.failed > 0
      ? [
          `${summary.failed} gave up${Option.match(summary.lastFailure, {
            onNone: () => "",
            onSome: (last) =>
              ` (latest ${last.messageId.slice(0, 8)} to ${last.to === "" ? "unknown" : last.to}: ${last.code})`,
          })}`,
        ]
      : []),
  ];

  return parts.length === 0
    ? Option.none<string>()
    : Option.some(`📮 outbox: ${parts.join("; ")}`);
};

export const unreadableLine = (reason: string) =>
  `📮 outbox unreadable: ${reason}; queued mail cannot be counted`;

export const outboxStatusLine = (
  status: {
    readonly outbox?: OutboxSummary | undefined;
    readonly outboxUnreadable?: string | undefined;
  },
  now: number
) => {
  if (status.outboxUnreadable !== undefined) {
    return Option.some(unreadableLine(status.outboxUnreadable));
  }

  return status.outbox === undefined
    ? Option.none<string>()
    : outboxLine(status.outbox, now);
};
