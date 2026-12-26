import { Flag, type Condition } from "@waystone/alchemy-product/Flags";
import { Flagship } from "@waystone/alchemy-product/Cloudflare/Flagship";
import { Study } from "@waystone/alchemy-product/Experiments";
import { Metric } from "@waystone/alchemy-product/Metrics";
import { ShareLinkCreated, SharePromptRendered } from "./events.ts";

const shares = Metric.people(ShareLinkCreated, {
  key: "shares",
  revision: 1,
  within: 24,
});
export const study = Study.define({
  id: "share_v1",
  control: "control",
  minPerArm: 10,
  primary: {
    key: "shares",
    definition: shares.definition,
    direction: "increase",
    threshold: 0.02,
  },
  windowHours: 24,
  measurement: {
    exposure: "shown",
    outcomes: { shares: "shared" },
    latenessMinutes: 5,
  },
});
const everyone = { all: [] };
const member = (key: string): Condition => ({
  path: "attributes.audiences",
  op: "contains",
  value: key + "@1",
});
const paid = member("paid_subscribers"),
  owner = member("org_owners"),
  free = { not: paid };
function gate(
  key: string,
  when: Condition,
  off: boolean | string = false,
  on: boolean | string = true,
) {
  return Flag.define({
    key,
    browser: true,
    enabled: true,
    fallback: "off",
    variants: Flag.variants(
      { key: "off", value: off, weight: 10000 },
      { key: "on", value: on, weight: 0 },
    ),
    rules: [{ name: "eligible", when, variant: "on" }],
  });
}
const pause = gate("pause_checkout", {
  path: "attributes.maintenance",
  op: "eq",
  value: true,
});
export const fastPath = Flagship.compile("cadence", pause);
export const initial = Flag.plan({
  segments: {},
  events: {
    shown: { event: SharePromptRendered.name, source: "browser" },
    shared: shares.spec.rule,
  },
  flags: [
    gate("billing_tab", { any: [paid, owner] }),
    gate("team_invites", owner),
    gate("offline_downloads", paid),
    gate("annual_recap", paid),
    gate("locked_upgrade_benefits", free),
    gate("privacy_consent_prompt", everyone),
    gate("post_signup_sms_opt_in", {
      path: "attributes.persona",
      op: "eq",
      value: "Free",
    }),
    pause,
    gate(
      "post_episode_experience",
      member("upgrade_modal_interacted"),
      "standard-share",
      "tailored-upgrade",
    ),
    gate("streak_celebration_toast", member("binge_listeners")),
    Flag.define({
      key: "share_prompt_variant",
      enabled: true,
      browser: true,
      salt: study.id,
      fallback: "control",
      experiment: study,
      variants: Flag.variants(
        {
          key: "control",
          weight: 3400,
          value: {
            headline: "Pass this lesson on",
            cta: "Create link",
            tone: "neutral",
          },
        },
        {
          key: "test",
          weight: 3300,
          value: {
            headline: "Who would love this?",
            cta: "Share with a friend",
            tone: "warm",
          },
        },
        {
          key: "test-2",
          weight: 3300,
          value: {
            headline: "Start a conversation",
            cta: "Send this lesson",
            tone: "bold",
          },
        },
      ),
      rules: [{ name: "pilot", when: everyone, rollout: 8000 }],
    }),
    Flag.define({
      key: "share_drawer_layout",
      enabled: true,
      browser: true,
      fallback: "compact",
      variants: Flag.variants(
        { key: "compact", weight: 5000, value: "compact" },
        { key: "expanded", weight: 5000, value: "expanded" },
      ),
      rules: [{ name: "layout", when: everyone }],
    }),
  ],
});
