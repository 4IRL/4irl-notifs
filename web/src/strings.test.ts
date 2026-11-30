import { describe, expect, it } from 'vitest';

import { strings } from './strings';

describe('app label strings', () => {
  it('formats Name (app_id) and keeps the owner lead-in text', () => {
    expect(strings.appLabelText({ name: 'URLs4IRL', appId: 'urls4irl' })).toBe(
      'URLs4IRL (urls4irl)',
    );
    expect(strings.ownerAppLead).toBe('App · ');
    expect(strings.appLabelSeparator).toBe(' ');
  });

  it('threads the formatted app text through the deprovision strings', () => {
    expect(strings.deprovisionAppForUser({ app: 'URLs4IRL (urls4irl)', user: 'bob' })).toBe(
      'Deprovision URLs4IRL (urls4irl) for bob',
    );
    expect(strings.dialogUserApp({ user: 'bob', app: 'URLs4IRL (urls4irl)' })).toBe(
      'bob · URLs4IRL (urls4irl)',
    );
  });
});

describe('needs attention strings', () => {
  it('builds the summary with singular and plural forms', () => {
    expect(strings.attentionSummary({ needing: 1, unavailable: 0 })).toBe('1 item needs attention');
    expect(strings.attentionSummary({ needing: 3, unavailable: 0 })).toBe('3 items need attention');
    expect(strings.attentionSummary({ needing: 2, unavailable: 1 })).toBe(
      '2 items need attention, 1 unavailable',
    );
  });

  it('builds the unavailable-only summary', () => {
    expect(strings.attentionUnavailableOnly({ unavailable: 2 })).toBe(
      '2 unavailable, nothing else needs attention',
    );
  });

  it('builds ready row text with singular and plural forms', () => {
    const row = (key: 'down' | 'pending' | 'unprovisioned' | 'dead', count: number, text = '') =>
      strings.attentionRowReady({ key, count, countText: text || String(count) });
    expect(row('down', 1)).toBe('1 down check');
    expect(row('down', 2)).toBe('2 down checks');
    expect(row('pending', 1)).toBe('1 pending identity request');
    expect(row('pending', 4)).toBe('4 pending identity requests');
    expect(row('unprovisioned', 1)).toBe('1 unprovisioned app');
    expect(row('unprovisioned', 2)).toBe('2 unprovisioned apps');
    expect(row('dead', 1)).toBe('1 dead delivery');
    expect(row('dead', 50, '50+')).toBe('50+ dead deliveries');
    expect(strings.attentionRowReady({ key: 'stalled', count: 1, countText: '1' })).toBe(
      'Heartbeat checker stalled',
    );
  });

  it('builds unavailable and loading rows', () => {
    expect(strings.attentionRowUnavailable('stalled')).toBe('Heartbeat checker status unavailable');
    expect(strings.attentionRowUnavailable('dead')).toBe('Dead deliveries unavailable');
    expect(strings.attentionRowLoading('down')).toBe('Down checks');
    expect(strings.attentionRowLoading('unprovisioned')).toBe('Unprovisioned apps');
  });

  it('builds the link text and hidden suffix', () => {
    expect(strings.attentionOpen({ tab: strings.tabHeartbeats })).toBe('Open Heartbeats');
    const suffix = (
      key: 'down' | 'stalled' | 'pending' | 'dead',
      status: 'loading' | 'unavailable' | 'ready',
      count = 0,
      countText = String(count),
    ) => strings.attentionLinkSuffix({ key, status, count, countText });
    expect(suffix('down', 'ready', 2)).toBe(', 2 down checks');
    expect(suffix('stalled', 'ready', 1)).toBe(', heartbeat checker stalled');
    expect(suffix('dead', 'ready', 50, '50+')).toBe(', 50+ dead deliveries');
    expect(suffix('pending', 'unavailable')).toBe(', identity requests unavailable');
    expect(suffix('dead', 'loading')).toBe(', dead deliveries checking');
  });
});

describe('strings module', () => {
  it('exposes the app heading and section titles', () => {
    expect(strings.appTitle).toBe('4IRL Notifications Admin');
    expect(strings.provisionHeading).toBe('Provision a user into an app');
    expect(strings.usersHeading).toBe('Users');
  });

  it('exposes form labels and actions', () => {
    expect(strings.appIdLabel).toBe('App ID');
    expect(strings.userIdLabel).toBe('User ID');
    expect(strings.emailLabel).toBe('Email');
    expect(strings.provisionAction).toBe('Provision');
    expect(strings.deprovisionAction).toBe('Deprovision');
    expect(strings.deleteAction).toBe('Delete');
  });

  it('builds a token-reveal message for a provisioned pair', () => {
    expect(strings.tokenRevealLead({ userId: 'alice', appId: 'urls4irl' })).toBe(
      'Token for alice @ urls4irl (copy now — shown once):',
    );
  });

  it('exposes the provision password reveal copy', () => {
    expect(strings.passwordRevealLead).toBe(
      "This person's password is shown only once. It replaces any earlier password for this person.",
    );
    expect(strings.noPasswordReturned).toBe('No password was returned by this request.');
    expect(strings.noPasswordRecovery).toBe(
      'If this person needs a new one, call POST /v1/apps/{app_id}/reset-password from the app that serves them.',
    );
    expect(strings.passwordCopied).toBe('Copied');
    expect(strings.passwordCopyUnavailable).toBe(
      'Copy not available. Select the password and copy it manually.',
    );
    expect(strings.copyPassword).toBe('Copy password');
    expect(strings.passwordGroupHeading).toBe('New password');
    expect(strings.passwordLabel).toBe('Password');
  });

  it('exposes the operator password reset copy', () => {
    expect(strings.resetPasswordAction).toBe('Reset password');
    expect(strings.closeDialog).toBe('Close');
    expect(strings.dialogItemUser).toBe('User');
    expect(strings.dialogItemUserApp).toBe('User · app');
    expect(strings.dialogUserApp({ user: 'alice', app: 'urls4irl' })).toBe('alice · urls4irl');
    expect(strings.dialogItemPerson).toBe('Person');
    expect(strings.dialogItemApp).toBe('App');
    expect(strings.dialogItemDelivery).toBe('Delivery');
    expect(strings.deprovisionDialogTitle).toBe('Deprovision app access?');
    expect(strings.deprovisionNotice).toBe(
      "Removes this person's access to this app. Their other apps are unaffected.",
    );
    expect(strings.deleteUserDialogTitle).toBe('Delete user?');
    expect(strings.deleteUserNotice).toBe('Removes this user from every app.');
    expect(strings.deletePersonDialogTitle).toBe('Delete person?');
    expect(strings.deletePersonNotice).toBe('Deletes the person, every app grant and token.');
    expect(strings.removeAppDialogTitle).toBe('Remove app?');
    expect(strings.removeAppNotice).toBe(
      'Removes the app, its publisher identity, every subscriber grant and delivery key, and the checks, routes and destinations it owns.',
    );
    expect(strings.removingAction).toBe('Removing');
    expect(strings.removingActionNamed({ name: 'U4I' })).toBe('Removing U4I');
    expect(strings.removingResult({ appId: 'u4i' })).toBe('Removing u4i…');
    expect(strings.appRemovedResult({ appId: 'u4i' })).toBe('Removed u4i.');
    expect(strings.appNotBoundError({ appId: 'zapp' })).toBe(
      'zapp has no approved delivery key yet. Approve its key request under App identities on the Apps tab, then add it again.',
    );
    expect(strings.appNotBoundRetryError({ appId: 'zapp' })).toBe(
      'zapp has no approved delivery key yet. Approve its key request under App identities on the Apps tab, then try again.',
    );
    expect(strings.replayDeliveryDialogTitle).toBe('Replay delivery?');
    expect(strings.replayDeliveryNotice).toBe('Sends the same message to the destination again.');
    expect(strings.replayBroadcastNotice).toBe(
      'Sends the same message to every subscriber of the app again.',
    );
    expect(strings.deliveryBroadcastPill).toBe('Broadcast');
    expect(strings.deliveryBroadcastSub).toBe('ntfy · all app subscribers');
    expect(strings.pendingBroadcastName).toBe('broadcast');
    expect(strings.pendingBroadcastDetail).toBe('ntfy · all app subscribers');
    expect(strings.dialogItemDestination).toBe('Destination');
    expect(strings.dialogItemRoute).toBe('Route');
    expect(strings.disableDestinationDialogTitle).toBe('Disable destination?');
    expect(strings.deleteDestinationDialogTitle).toBe('Delete destination?');
    expect(strings.deleteRouteDialogTitle).toBe('Delete route?');
    expect(strings.dialogItemCheck).toBe('Check');
    expect(strings.dialogItemSend).toBe('Send key');
    expect(strings.dialogItemKey).toBe('Key');
    expect(strings.dialogKeyForApp({ hint: 'dak_7Q2m', app: 'tasktracker' })).toBe(
      'dak_7Q2m for tasktracker',
    );
    expect(strings.pauseHeartbeatDialogTitle).toBe('Pause check?');
    expect(strings.deleteHeartbeatDialogTitle).toBe('Delete check?');
    expect(strings.cancelSendDialogTitle).toBe('Cancel scheduled send?');
    expect(strings.rejectIdentityDialogTitle).toBe('Reject identity request?');
    expect(strings.revokeKeyDialogTitle).toBe('Revoke key?');
    expect(strings.unbindAppDialogTitle).toBe('Unbind app?');
    expect(strings.rotateDestinationDialogTitle).toBe('Rotate signing secret?');
    expect(strings.rotateTokenDialogTitle).toBe('Revoke and re-mint publisher token?');
    expect(strings.confirmResetPasswordAction).toBe('Confirm reset');
    expect(strings.resettingPasswordAction).toBe('Resetting…');
    expect(strings.resetPasswordNotice).toBe(
      'Resetting replaces the current password immediately.',
    );
    expect(strings.resetPasswordUnavailable).toBe('Reset unavailable: email not loaded.');
    expect(strings.resetPasswordDone).toBe('Done');
    expect(strings.resetPasswordTriggerNamed({ user: 'alice@example.com' })).toBe(
      'Reset password for alice@example.com',
    );
    expect(strings.resetPasswordConfirmNamed({ user: 'alice@example.com' })).toBe(
      'Confirm reset password for alice@example.com',
    );
    expect(strings.resetPasswordBusyNamed({ user: 'alice@example.com' })).toBe(
      'Resetting password for alice@example.com',
    );
    expect(strings.resetPasswordDoneNamed({ user: 'alice@example.com' })).toBe(
      'Done with password for alice@example.com',
    );
    expect(strings.resetPasswordRevealLead({ user: 'alice@example.com' })).toBe(
      'The new password for alice@example.com is shown only once. It replaces any earlier password.',
    );
    expect(strings.resetPasswordNotFound).toBe(
      'This person does not exist, or has no access in this app. Refresh the list.',
    );
    expect(strings.deprovisionNotFound).toBe(
      'This person does not exist, or has no access in this app. Refresh the list.',
    );
    expect(strings.resetPasswordFailed).toBe('Could not reset the password. Try again.');
    expect(strings.resetPasswordDefaultRetrySeconds).toBe(60);
    expect(strings.resetPasswordDialogTitle).toBe('Reset password?');
    expect(strings.resetPasswordTimedOut).toBe(
      'The reset took too long. The password may have changed — reset again to get a new one.',
    );
  });

  it('builds shared-banner messages that name the failed action', () => {
    expect(strings.usersLoadFailed({ detail: 'down' })).toBe('Could not load users. down');
    expect(strings.deprovisionFailed({ appId: 'urls4irl', detail: 'down' })).toBe(
      'Could not remove access to urls4irl. down',
    );
    expect(strings.deleteUserFailed({ detail: 'down' })).toBe('Could not delete the user. down');
    expect(strings.deletePersonFailed({ detail: 'down' })).toBe(
      'Could not delete the person. down',
    );
    expect(strings.removeAppFailed({ appId: 'urls4irl', detail: 'down' })).toBe(
      'Could not remove urls4irl. down',
    );
  });

  it('formats the reset 429 wait so it reads correctly for any count', () => {
    expect(strings.resetPasswordTooMany({ seconds: 42 })).toBe(
      'Too many password changes. Try again in 42 s.',
    );
    expect(strings.resetPasswordTooMany({ seconds: 1 })).toBe(
      'Too many password changes. Try again in 1 s.',
    );
    expect(strings.resetPasswordTooMany({ seconds: 1 })).not.toContain('seconds');
  });

  it('exposes validation and empty-state copy', () => {
    expect(strings.invalidAppId).toBe('App ID must be lowercase letters, digits, or underscores.');
    expect(strings.invalidUserId).toBe(
      'User ID must be lowercase letters, digits, underscores, or hyphens.',
    );
    expect(strings.invalidEmail).toBe('Enter a valid email address.');
    expect(strings.usersEmpty).toBe('No users provisioned yet.');
  });

  it('exposes the send-test-notification copy, including param builders', () => {
    expect(strings.sendTestHeading).toBe('Send test notification');
    expect(strings.sendTestTargetAppLabel).toBe('Target app');
    expect(strings.sendTestChannelLabel).toBe('Channel');
    expect(strings.sendTestMessageLabel).toBe('Message');
    expect(strings.sendTestDefaultChannel).toBe('all');
    expect(strings.sendTestDefaultMessage).toBe('Test notification from 4IRL admin');
    expect(strings.sendTestAction).toBe('Send test notification');
    expect(strings.sendTestSending).toBe('Sending…');
    expect(strings.sendTestLoading).toBe('Loading users…');
    expect(strings.sendTestSelectHint).toBe('Select one or more users to send a test.');
    expect(strings.sendTestNoUsersForApp).toBe('No users provisioned for this app.');
    expect(strings.sendTestDelivered).toBe('Delivered');
    expect(strings.sendTestFailed).toBe('Failed');
    expect(strings.sendTestColumnUser).toBe('User');
    expect(strings.sendTestColumnApp).toBe('App');
    expect(strings.sendTestColumnTopic).toBe('Topic');
    expect(strings.sendTestSelectColumnAria).toBe('Select');
    expect(strings.sendTestInvalidChannel).toBe(
      'Channel must be lowercase letters, numbers, or underscores.',
    );
    expect(strings.sendTestConfirmSend).toBe('Send anyway');
    expect(strings.sendTestTitle({ appName: 'Chore Reaper' })).toBe('Chore Reaper test');
    expect(strings.sendTestFieldHint({ title: 'Chore Reaper test' })).toBe(
      'Subscribers listen on all. Arrives titled “Chore Reaper test”.',
    );
    expect(strings.sendTestChannelWarning({ channel: 'alerts' })).toBe(
      'This test will publish to “alerts” — no subscriber listens there.',
    );
    expect(strings.sendTestSelectedCount({ count: 2 })).toBe('2 selected');
    expect(strings.sendTestSelectAria({ who: 'alice@example.com' })).toBe(
      'Select alice@example.com',
    );
    expect(strings.sendTestResultsSummary({ sent: 2, total: 3, failed: 1 })).toBe(
      'Sent to 2 of 3 users · 1 failed',
    );
    expect(
      strings.sendTestResultDetail({ messageId: 'VkT2p9wQ', topic: 'urls4irl-hash-all' }),
    ).toBe('id VkT2p9wQ · urls4irl-hash-all');
  });

  it('words the local-time hints with the viewer zone and no longer claims UTC', () => {
    const hint =
      'Times are shown in your local time zone (Asia/Kolkata); the abbreviations on each time follow daylight saving.';
    expect(strings.timesLocalHint({ zone: 'Asia/Kolkata' })).toBe(hint);
    expect(strings.pendingSendsHint({ limit: 50, zone: 'Asia/Kolkata' })).toContain(hint);
    expect(strings.heartbeatsHint({ zone: 'Asia/Kolkata' })).toContain(hint);
    expect(strings.pendingSendsHint({ limit: 50, zone: 'Asia/Kolkata' })).not.toContain(
      'Times are UTC',
    );
    expect(strings.heartbeatsHint({ zone: 'Asia/Kolkata' })).not.toContain('Times are UTC');
  });

  it('exposes the tab and delivery status card copy', () => {
    expect('tabProvisioning' in strings).toBe(false);
    expect('tabDelivery' in strings).toBe(false);
    expect(strings.tabApps).toBe('Apps');
    expect(strings.tabPeople).toBe('People');
    expect(strings.tabRouting).toBe('Routing');
    expect(strings.tabActivity).toBe('Activity');
    expect(strings.deliveryStatusRefresh).toBe('Refresh status');
    expect(strings.deliveryStatusChecking).toBe('Checking…');
    expect(strings.deliveryStatusSchemaValue({ current: 3, expected: 4 })).toBe('3 of 4');
    expect(
      strings.deliveryStatusFailureValue({ version: 5, failedAt: '2026-10-17 06:00 UTC' }),
    ).toBe('v5 · 2026-10-17 06:00 UTC');
    expect(strings.deliveryStatusUnreachableDetail({ message: 'boom' })).toBe(
      'Could not reach delivery-api: boom',
    );
  });

  it('names a row in the narrow-layout kebab menu', () => {
    expect(strings.rowActionsFor({ row: 'urls4irl/nightly' })).toBe('Actions for urls4irl/nightly');
    expect(strings.routeRowLabel({ id: 7 })).toBe('route 7');
  });

  it('exposes the edit dialog copy', () => {
    expect(strings.discardChangesMessage).toBe('Discard unsaved changes?');
    expect(strings.discardChanges).toBe('Discard changes');
    expect(strings.keepEditing).toBe('Keep editing');
    expect(strings.editRowGone).toBe('This item was removed. Close this dialog to continue.');
    expect(strings.closeAction).toBe('Close dialog');
    expect(strings.editDestinationNamed({ name: 'ops' })).toBe('Edit destination ops');
    expect(strings.editRouteTitle).toBe('Edit route');
    expect(strings.editAppNamed({ appId: 'u4i' })).toBe('Edit app u4i');
    expect(strings.appSavedResult({ appId: 'u4i' })).toBe('Saved u4i.');
    expect(strings.publisherMintedResult({ appId: 'u4i' })).toBe(
      'Publisher token minted for u4i. delivery-api stores it sealed; it is never shown.',
    );
    expect(strings.publisherRemintedResult({ appId: 'u4i' })).toBe(
      'Publisher token re-minted for u4i.',
    );
    expect(strings.publisherRotatedResult({ appId: 'u4i' })).toBe(
      'Publisher token for u4i revoked and re-minted. The old token no longer works.',
    );
    expect(strings.publisherMintedButRegisterFailed).toBe(
      'Publisher token minted, but registering the app failed: ',
    );
    expect(strings.unregisteredAppsHint).toContain('POST /v1/apps/{app_id}/provision');
    expect(strings.unregisteredAppsHint).toContain('its own delivery key');
    expect(strings.unregisteredAppsHint).not.toContain('provision-app');
  });

  it('exposes the people section heading, status copy, and column headers', () => {
    expect(strings.peopleHeading).toBe('People');
    expect(strings.peopleLoading).toBe('Loading people…');
    expect(strings.peopleEmpty).toBe('No people recorded yet.');
    expect(strings.peopleLoadError).toBe('Could not load people.');
    expect(strings.columnPersonHash).toBe('Person hash');
    expect(strings.columnEmail).toBe('Email');
    expect(strings.columnCreated).toBe('Created');
  });
});
