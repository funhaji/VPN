# Premium administration

- **Premium → Subscriptions → Pause trials** stops new trial activations immediately on the server. Existing trials and paid subscriptions keep their current access; paid keys can still be redeemed. **Enable trials** reverses the pause. The setting is shared in the premium database and defaults to enabled on upgrade.
- Subscriptions is the default view. Key creation and linked-device details are collapsed; server management and device/audit tools have separate views.
- Use **All / Paid / Trials** and reference search to find a subscription. **Delete** permanently removes either type after confirmation, clears its active device bindings, redemptions and usage sessions, and retains security audit history and device blocks. Other subscriptions are not deleted.
- Deleting a trial removes its eligibility links. A device without another trial link may claim again once trials are enabled, unless blocked or already on an active subscription.
- Deletion prevents new access and recovery through Astro; it cannot invalidate provider credentials already copied outside the app.
- In the main server list, **★ Premium** shows only servers marked premium. It combines with protocol, search, selection and custom-category filters; click it again to show all tiers.

The premium schema initializes automatically on the first premium request. No app rebuild is needed for these admin controls.
