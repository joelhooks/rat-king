import { execFileSync } from "node:child_process";

export const revision = () => {
  const commit = execFileSync(
    "git",
    ["rev-parse", "--verify", "HEAD^{commit}"],
    {
      cwd: import.meta.dirname,
      encoding: "utf-8",
      env: { PATH: process.env.PATH },
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }
  ).trim();

  if (!/^[a-f0-9]{40,64}$/u.test(commit)) {
    throw new Error("Cannot identify MCP source revision");
  }

  return commit;
};
