import React from "react";
import { createRoot } from "react-dom/client";
import { AuthGate } from "./AuthGate";
import { finishHimalayasLogin, HimalayasCallback } from "./HimalayasCallback";
import "./styles.css";

const callback =
  location.pathname === "/himalayas/callback"
    ? finishHimalayasLogin().then(
        () =>
          "Himalayas connected. Return to your RoleLoop job and request the employer application link.",
        (error: Error) =>
          error.message ||
          "Himalayas sign-in failed. Return to your job and try again.",
      )
    : null;

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {callback ? <HimalayasCallback completion={callback} /> : <AuthGate />}
  </React.StrictMode>,
);
