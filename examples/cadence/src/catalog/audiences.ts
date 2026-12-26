import { Audience } from "@waystone/alchemy-product/Audiences";
import {
  UpgradeModalInteracted,
  EpisodeCompleted,
  SubscriptionActivated,
  OwnerVerified,
} from "./events.ts";

export const audiences = [
  {
    key: "upgrade_modal_interacted",
    ...Audience.atLeast(1, UpgradeModalInteracted).within(168),
  },
  {
    key: "binge_listeners",
    ...Audience.atLeast(3, EpisodeCompleted).within(72),
  },
  {
    key: "paid_subscribers",
    ...Audience.atLeast(1, SubscriptionActivated.tag, {
      source: "domain",
    }).within(720),
  },
  {
    key: "org_owners",
    ...Audience.atLeast(1, OwnerVerified, { source: "server" }).within(720),
  },
];
