import React from "react";
import ReactDOM from "react-dom/client";
import { DesktopPetApp } from "./DesktopPetApp";
import "./desktop-pet.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <DesktopPetApp />
  </React.StrictMode>,
);
