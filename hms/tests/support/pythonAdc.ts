import { spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import keys from "../../zmq/curve-keys.json";

// The production ADC stores its databases beside the package. Keep the copy
// and data directory for the lifetime of the harness, including ADC restarts.
export function copyPythonAdc(dbFile: string) {
  const src = path.join(path.dirname(dbFile), "src");
  cpSync(path.resolve("../adc/src/adc"), path.join(src, "adc"), {
    recursive: true,
    filter: (file) => !["logs", "__pycache__"].includes(path.basename(file)),
  });
  return src;
}

export async function startPythonAdc(
  src: string,
  endpoint: string,
  credentials: Record<string, string>,
  loseBatchAcks = false,
) {
  const args = [
    "tests/support/pythonAdcAction.py",
    path.resolve(src, "../data"),
  ];
  if (loseBatchAcks) args.push("--lose-batch-acks");
  const adc = spawn(process.env.ADC_PYTHON!, args, {
    env: {
      ...process.env,
      PYTHONPATH: src,
      ADC_HMS_URL: "",
      ADC_ZMQ_ENDPOINT: endpoint,
      ADC_ZMQ_SERVER_KEY: keys.serverPublicKey,
      ADC_CAB1_CREDENTIAL: "",
      ADC_CAB2_CREDENTIAL: "",
      ADC_CAB3_CREDENTIAL: "",
      ...credentials,
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exited = once(adc, "close");
  await once(adc, "spawn");
  const replies = createInterface({ input: adc.stdout })[
    Symbol.asyncIterator
  ]();
  return {
    async action(name: string) {
      adc.stdin.write(name + "\n");
      const reply = await replies.next();
      if (reply.done) throw new Error(`ADC exited during ${name}`);
      return JSON.parse(reply.value);
    },
    async stop(signal?: NodeJS.Signals) {
      if (signal) adc.kill(signal);
      else adc.stdin.end();
      await exited;
    },
  };
}
