import {
  showToast,
  Toast
} from "@vicinae/api";
import { execFileSync } from "node:child_process";

export async function runCmdDetached(args: string[]): Promise<void> {
  const cmdStr = args.join(" ")

  try {
    execFileSync(args.shift()!, args, {
      encoding: "utf8"
    });
  } catch (err) {
    await showToast({
      style: Toast.Style.Failure,
      title: `Failed to launch ${cmdStr}`,
      message: err instanceof Error ? err.message : String(err),
    });
  }
}
