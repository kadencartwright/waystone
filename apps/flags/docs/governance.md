# Team access and release approvals

The deployment owner uses `ADMIN_TOKEN`. Use it to set up the environment and issue a separate credential to each teammate or automation account. The owner is trusted across all environments and controls policy. Keep that credential restricted to the people administering the deployment.

## Set up a protected environment

1. Sign in as the deployment owner. Choose the environment, then open **Governance → Team & access**.
2. Issue an editor token for the person preparing changes and a reviewer token for a different person. Save each token when shown and deliver it privately. A lost credential must be revoked and replaced.
3. Choose **Require approval**. The policy applies to the entire environment, including direct API calls, automation and the owner. Other environments keep their own policy. New environments start with direct publishing enabled for admins and the owner.
4. Sign in as the editor, prepare a draft, then choose **Request approval**. Review the changes, supply a release message and submit. The pending proposal records the complete configuration and its base version. The existing release stays active.
5. The reviewer opens **Governance → Reviews**, selects the request, inspects the changes and optionally leaves a comment. **Approve & publish** releases the submitted configuration in a single transaction. **Reject** closes it without publishing. Authors can withdraw pending requests.
6. Check **History** for the author and publisher, or **Governance → Audit log** for actor identities and actions. Restoring an old configuration only creates a local draft. The current policy still applies.

## Permissions

All console identities can read configuration, targeting definitions, history, aggregate analytics, experiment reports, review proposals, comments and the audit log for their environment. Treat that data as internal. Only owners and admins can look up individual journeys and sampled decisions, manage ingestion delivery, or import and preview audiences. Editors can map events and propose eligible [experiment rollouts](../../../docs/proposals.md). The viewer and reviewer consoles also include the simulator. The table covers additional permissions.

| Role | Submit a draft | Approve another person's draft | Publish directly if allowed | SDK key and integrations | Team and policy |
| --- | --- | --- | --- | --- | --- |
| Viewer | No | No | No | No | No |
| Editor | Yes | No | No | No | No |
| Reviewer | No | Yes | No | No | No |
| Admin | Yes | Yes | Yes | Yes | No |
| Deployment owner | Yes | Yes | Yes | Yes | Yes |

Only the owner can list active team members, issue credentials, revoke credentials and change the approval policy. Changing a member's role requires revocation and reissue. Revocation also cancels pending requests by that identity. Revoking an admin token cannot retract a server SDK key that admin previously obtained. To rotate derived server SDK keys, rotate `ADMIN_TOKEN` and update the applications that use those keys. Team tokens are independent of the deployment owner secret.

## API

Use the [HTTP API](api.md) conventions with an owner or team bearer token. A server SDK credential cannot access these routes.

| Method | Path after `/v1/{environment}/` | Request or response |
| --- | --- | --- |
| GET | `session` | Returns `{actor:{id,name,role},requireApproval}` |
| GET | `members` | Lists active members without tokens or token hashes |
| PUT | `members` | Send `{name,role}`. Returns HTTP 201 with `{id,name,role,token}` once |
| PUT | `members/{id}` | Send `{"revoke":true}` |
| PUT | `policy` | Send `{"requireApproval":true}` or `false` for the field |
| PUT | `reviews` | Send the same `{version,config,message}` as a release. Returns HTTP 201 with `{id,version,state}` |
| GET | `reviews` | Lists up to 100 requests, pending first and then newest first |
| GET | `reviews/{id}` | Returns full proposal, author, state, base version and any decision |
| PUT | `reviews/{id}` | Send `{decision,comment?}` with `approve`, `reject` or `cancel`. Approval returns the published `{version,config}` |
| GET | `audit` | Returns `{entries,before}`, newest first. Append `?before={cursor}` for the next 100 entries, until the cursor is null |

When approval is required, `PUT config` returns HTTP 403. Use `PUT reviews` and keep the returned ID. Polling `GET reviews/{id}` is sufficient to check the decision. A request may be `pending`, `approved`, `rejected`, `cancelled` or `superseded`. A newer release supersedes pending proposals made against an older version. Attempting to decide a superseded or already closed request returns HTTP 409. Rebase changes on the latest configuration and submit a new request. A request's message is limited to 256 characters and comments to 512. Do not put secrets in either field.

## Guarantees and boundaries

- Team tokens contain 256 random bits and use the `ft_` prefix. D1 stores their SHA-256 digest. The console uses tab-scoped session storage. Tokens remain valid until revoked. Grant one credential per person or process. The service distinguishes credentials and cannot verify that two credential holders are different humans. It has no SSO or automatic directory synchronization.
- D1 checks the release policy at insertion time, rejects a second review decision and compares approved content with the exact stored proposal. Approval, release, experiment design registrations, webhook queueing and audit entries commit together. A concurrent publication can win the version race. The losing transaction rolls back.
- Management writes, SDK key retrieval and review decisions include server-generated audit metadata. The log records identity IDs, names, roles, timestamps, action and details. It omits the credential material. Updates and deletes are blocked by database triggers. The deployment owner can explicitly disable the approval policy, and the audit log records the change. A person with direct D1 schema administration can alter those protections.
- Historical releases created before this migration have no actor information. Proposals, member records and audit events persist in D1 and count toward storage. They have no automatic retention policy. Exposure and evaluation data follow their own reporting paths.

## Verification

Run `pnpm --filter @waystone/flags exec vitest run test/governance.test.ts` for D1 integration checks. After installing Chromium and building the console, `pnpm --filter @waystone/flags exec node scripts/test-governance-console.ts` exercises the workflow in a disposable local environment.
