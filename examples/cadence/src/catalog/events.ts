import * as Domain from "@alchemy.run/domain";
import * as S from "effect/Schema";
import { ProductEvent } from "@waystone/alchemy-product/Events";

const episode = { episode: S.NonEmptyString };
const browser = ProductEvent.browser;
export const PageViewed = browser("PageViewed", { path: S.String });
export const PlaybackHeartbeat = browser("PlaybackHeartbeat", {
  ...episode,
  seconds: S.Int,
});
export const EpisodeStarted = browser("EpisodeStarted", episode);
export const EpisodeCompleted = browser("EpisodeCompleted", episode);
export const LockedEpisodeClicked = browser("LockedEpisodeClicked", episode);
export const UpgradeModalOpened = browser("UpgradeModalOpened", episode);
export const UpgradeModalInteracted = browser(
  "UpgradeModalInteracted",
  episode,
);
export const UpgradeModalDismissed = browser("UpgradeModalDismissed", episode);
export const SharePromptRendered = browser("SharePromptRendered", {
  ...episode,
  variant: S.String,
});
export const ShareLinkCreated = browser("ShareLinkCreated", episode);
export const NotificationOptInChanged = browser("NotificationOptInChanged", {
  enabled: S.Boolean,
});
export const OwnerVerified = ProductEvent.server("OwnerVerified", {
  organization: S.String,
});
export const events = [
  PageViewed,
  PlaybackHeartbeat,
  EpisodeStarted,
  EpisodeCompleted,
  LockedEpisodeClicked,
  UpgradeModalOpened,
  UpgradeModalInteracted,
  UpgradeModalDismissed,
  SharePromptRendered,
  ShareLinkCreated,
  NotificationOptInChanged,
  OwnerVerified,
];
const billing = {
  listener: S.NonEmptyString,
  id: S.NonEmptyString,
  email: S.String,
  paymentSecret: S.String,
};
export class SubscriptionActivated extends Domain.Event(
  "SubscriptionActivated",
  { ...billing, plan: S.String },
) {}
export class InvoiceVoided extends Domain.Event("InvoiceVoided", {
  ...billing,
  reasonCode: S.Int,
}) {}
const projection = {
  tenant: () => "cadence",
  subject: (e: { listener: string }) => e.listener,
  id: (e: { id: string }) => e.id,
};
export const activation = ProductEvent.from(SubscriptionActivated, {
  ...projection,
  allow: ["plan"],
});
export const voided = ProductEvent.from(InvoiceVoided, {
  ...projection,
  allow: ["reasonCode"],
});
