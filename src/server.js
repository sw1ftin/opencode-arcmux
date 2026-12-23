import { Plugin } from "@opencode/plugin";
import { PLUGIN_ID } from "./format.js";
import { ArcmuxRpc } from "./rpc.js";
import { ServerState } from "./service.js";
import { acquireDiscordRuntime } from "./discord-runtime.js";

export const plugin = Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const state = new ServerState({ storage: ctx.storage });
    await state.init();
    let discord = null;

    const registration = await ctx.rpc.register(ArcmuxRpc, {
      status: async () => state.status(),
      refresh: async (input) => state.refresh(input ?? {}),
      loginStart: async () => state.loginStart(),
      loginPoll: async (input) => state.loginPoll(input ?? {}),
      loginCancel: async (input) => state.loginCancel(input ?? {}),
      logout: async () => state.logout(),
      syncModels: async () => state.syncModels(),
      getSettings: async () => state.getSettings(),
      setSettings: async (input) => {
        const result = await state.setSettings(input ?? {});
        if (input && typeof input === "object" && input.discordEnabled !== undefined) {
          discord?.apply(result.settings?.discordEnabled);
        }
        return result;
      },
    });

    discord = acquireDiscordRuntime();
    discord.apply(state.getSettings().settings.discordEnabled);

    return async () => {
      discord?.release();
      await registration.dispose();
    };
  },
});

export default plugin;
