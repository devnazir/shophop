// Where the in-chat store picker's page lives. In the bundle (dist/shophop.js) it is dist/picker.html.
import { fileURLToPath } from "node:url";

export const PICKER_HTML_PATH = fileURLToPath(new URL("./picker.html", import.meta.url));
