// Node 는 «import DATA from "x.json"» 에 import 속성을 요구한다. Cloudflare 용 src/brawl.js 는 그대로 두고, 여기서 .json 을 모듈로 바꿔 읽는다.
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

export async function load(url, context, nextLoad) {
  if (url.startsWith("file:") && url.endsWith(".json") && !context.importAttributes?.type) {
    const text = await readFile(fileURLToPath(url), "utf8");
    return { format: "module", source: "export default " + text + ";", shortCircuit: true };
  }
  return nextLoad(url, context);
}
