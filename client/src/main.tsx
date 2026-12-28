import "./App.css";
import "@fontsource-variable/pretendard/dynamic-subset.css";
import "@fontsource-variable/jetbrains-mono/wght.css";
import "./styles/tokens.css";
import "./index.css";
import { sendStartupRequests } from "./core/startup/index";

// The page asks for this small file and for the app at the same time (vite.config.ts).
sendStartupRequests(window.location.search);
void import("./start");
