import { invoke } from "@tauri-apps/api/core";
import type {
  DesktopPetBootstrap,
  DesktopPetPosition,
  DesktopPetSettings,
} from "@/desktop-pet/types";

export const desktopPetApi = {
  getBootstrap: () => invoke<DesktopPetBootstrap>("desktop_pet_get_bootstrap"),
  setEnabled: (enabled: boolean) =>
    invoke<DesktopPetSettings>("desktop_pet_set_enabled", { enabled }),
  updateSettings: (settings: DesktopPetSettings) =>
    invoke<DesktopPetSettings>("desktop_pet_update_settings", { settings }),
  savePosition: () =>
    invoke<DesktopPetPosition | null>("desktop_pet_save_position"),
  triggerDemo: (action: string) =>
    invoke<void>("desktop_pet_trigger_demo", { action }),
};
