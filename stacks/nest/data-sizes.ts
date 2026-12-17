import type { UnitProps } from "../../packages/alchemy-nest/src/systemd.ts";

const quote = (value: string): string =>
  `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%").replaceAll("$", "$$")}"`;

export const dataSizesService = "rat-king-data-sizes.service";

export const dataSizesUnit = (input: {
  readonly home: string;
  readonly script: string;
  readonly dataRoot: string;
  readonly output: string;
  readonly ready: string;
}): UnitProps => ({
  enabled: false,
  home: input.home,
  name: dataSizesService,
  restartOn: [input.ready],
  scope: "user",
  sections: [
    {
      lines: [
        [
          "Description",
          "Rat King data directory sizes, measured once a day at idle priority",
        ],
      ],
      name: "Unit",
    },
    {
      lines: [
        ["Type", "oneshot"],
        [
          "ExecStart",
          `/usr/bin/nice -n 19 /usr/bin/ionice -c3 /usr/bin/python3 ${[input.script, input.dataRoot, input.output].map(quote).join(" ")}`,
        ],
        ["Slice", "rat-king.slice"],
        ["MemoryMax", "256M"],
        ["MemorySwapMax", "0"],
        ["TasksMax", "16"],
        ["UMask", "0077"],
        ["TimeoutStartSec", "2h"],
      ],
      name: "Service",
    },
  ],
  started: false,
});

export const dataSizesTimer = (home: string, ready: string): UnitProps => ({
  home,
  name: "rat-king-data-sizes.timer",
  restartOn: [ready],
  scope: "user",
  sections: [
    {
      lines: [["Description", "Rat King data directory sizes, once a day"]],
      name: "Unit",
    },
    {
      lines: [
        ["OnCalendar", "*-*-* 07:40:00 UTC"],
        ["Unit", dataSizesService],
      ],
      name: "Timer",
    },
    { lines: [["WantedBy", "default.target"]], name: "Install" },
  ],
});

export const renderDataSizesScript =
  () => String.raw`import json, os, subprocess, sys, tempfile, time
root, out = sys.argv[1], sys.argv[2]
sizes = {}
for name in ['celld', 'seaweedfs']:
    walked = subprocess.run(['du', '-sb', '--', os.path.join(root, name)], capture_output=True, text=True)
    first = walked.stdout.split('\t', 1)[0].strip()
    if walked.returncode != 0 or not first.isdigit():
        sys.stderr.write('du gave no complete total for ' + name + ' (exit ' + str(walked.returncode) + '); keeping the previous sizes\n')
        sys.exit(1)
    sizes[name] = int(first)
sizes['measuredAt'] = time.time()
fd, temp = tempfile.mkstemp(dir=os.path.dirname(out), prefix='.data-sizes-')
try:
    with os.fdopen(fd, 'w') as target:
        json.dump(sizes, target)
        target.flush()
        os.fsync(target.fileno())
    os.chmod(temp, 0o600)
    os.replace(temp, out)
except BaseException:
    if os.path.exists(temp):
        os.unlink(temp)
    raise
`;
