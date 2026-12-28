import { setIdSeparator } from "../model/factory";
import { previewDDL } from "./preview";

setIdSeparator("w");

self.onmessage = (event: MessageEvent<string>) => self.postMessage(previewDDL(event.data));
