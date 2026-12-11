// Some transitive HTTP dependencies expect the browser File global. Node 18
// exposes the implementation through buffer but does not install it globally.
import { File as NodeFile } from "buffer";

const runtime = globalThis as typeof globalThis & { File?: typeof NodeFile };
if (typeof runtime.File === "undefined") {
  runtime.File = NodeFile;
}
