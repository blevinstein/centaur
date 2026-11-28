import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const manifest = parse(readFileSync("docs/slack-app-manifest.yml", "utf8"));
const botEvents: string[] = manifest.settings.event_subscriptions.bot_events;
const scopes: string[] = manifest.oauth_config.scopes.bot;

describe("the Slack app manifest", () => {
  it.each(botEvents.filter((event) => event.startsWith("message.")))(
    "subscribes to %s only with the matching history scope",
    (event) => {
      expect(scopes).toContain(`${event.slice("message.".length)}:history`);
    },
  );

  it("grants the scope Slack file upload needs for outbound attachments", () => {
    expect(scopes).toContain("files:write");
  });

  it("shows the Messages tab when it subscribes to direct messages", () => {
    expect(botEvents).toContain("message.im");
    expect(manifest.features.app_home.messages_tab_enabled).toBe(true);
  });
});
