// Centralized user-facing copy for the ntfy setup page. No component inlines a
// user-facing string; every heading, label, hint and message lives here so wording
// stays consistent and is changed in one place.

export const strings = {
  pageHeading: 'Set up notifications',
  // Lead paragraph parts: "Get <displayName> notifications on your phone with the free <ntfy> app. ..."
  leadBefore: 'Get ',
  leadAfterName: ' notifications on your phone with the free ',
  leadNtfy: 'ntfy',
  leadAfterNtfy: ' app. Takes about 2 minutes.',
  errorHeading: "This setup link isn't complete",
  errorBody:
    'Open it again from the notification settings in the app that sent you here. Those settings build the link with your details filled in.',
  tabsAriaLabel: 'Your phone',
  tabIphone: 'iPhone',
  tabAndroid: 'Android',
  hintDetected: (platformLabel: string) => `Detected ${platformLabel} — not right? Switch above.`,
  hintShowing: (platformLabel: string) => `Showing ${platformLabel} steps.`,
  hintPickPhone: 'Which phone do you have? Pick one to see its steps. Copy buttons work here too.',
  qrHeading: 'Continue on your phone',
  qrAriaLabel: 'QR code that opens this setup page on your phone',
  qrChannelsOmitted:
    'This code leaves out your extra channels. To see them all on your phone, open the setup link there, or follow the steps here.',
  qrCaption: "Scan with your phone's camera. Copy buttons and one-tap links work best there.",
  stepsHere: 'Follow the steps here instead',
  footer: 'This page never sees your password and sends nothing anywhere.',
  copyButton: 'Copy',
  // Accessible name of the idle button; the visible text is just "Copy".
  copyButtonLabel: (label: string) => `Copy ${label}`,
  copiedButton: 'Copied!',
  // Screen-reader announcement for the polite live region next to the button.
  copiedAnnouncement: (label: string) => `${label} copied to clipboard`,
  copyError: "Couldn't copy. Press and hold the value above to select it.",

  // Shared step copy. Bold segments are split out so components render <b> without HTML in strings.
  // Cue appended to the accessible name of links that open a new tab.
  opensInNewTab: ' (opens in a new tab)',
  // Install card. The store names are plain text: the page ships no brand artwork or logos.
  installCardHeading: 'Get the ntfy app',
  installCardNote: "It's free. Skip this if you already have it.",
  // Prefix of each store link's accessible name: "Get ntfy on Google Play (opens in a new tab)".
  getNtfyOn: 'Get ntfy on ',
  googlePlayName: 'Google Play',
  fDroidName: 'F-Droid',
  appStoreName: 'App Store',
  logInTitle: 'Log in',
  labelServiceUrl: 'Service URL',
  labelUsername: 'Username',
  labelPersonalTopic: 'Your notifications topic',
  labelBroadcastTopic: 'Announcements topic',
  // Segments around the app name, so the name can render as a return link (the
  // leadBefore / leadAfterName precedent).
  passwordNoteBefore: 'Password: the notification password you set in ',
  passwordNoteAfter: ". It's never shown on this page.",
  testItTitle: 'Test it',
  testItBefore: 'Back in ',
  testItAfterName: ', tap ',
  testItBold: 'Send test notification',
  testItAfter: '.',

  // iPhone steps
  iosServerTitle: 'Set the default server',
  iosServerBefore: 'ntfy → Settings → ',
  iosServerBold: 'Default server',
  iosServerAfter: ' → paste this address, then tap Save:',
  labelDefaultServer: 'Default server',
  iosServerWarning:
    "Paste it exactly, with no trailing slash. If it doesn't match, notifications never arrive and nothing tells you why.",
  iosLogInBefore: 'Settings → ',
  iosLogInBold: 'Users',
  iosLogInAfter: ' → Add user.',
  iosPersonalTitle: 'Subscribe to your notifications',
  iosPersonalBefore: 'Tap ',
  iosPersonalBold: '+',
  iosPersonalAfter: ' at the top right of the topic list, then paste this into ',
  iosPersonalFieldBold: 'Topic name',
  iosPersonalServerBefore: '. Leave ',
  iosPersonalServerBold: 'Use another server',
  iosPersonalServerAfter: ' off.',
  iosBroadcastTitle: 'Subscribe to announcements',
  iosBroadcastBefore: 'Tap ',
  iosBroadcastBold: '+',
  iosBroadcastAfter: ' again and paste this the same way as step 3:',

  // Android steps
  androidLogInBefore: 'ntfy → Settings → ',
  androidLogInBold: 'Manage users',
  androidLogInAfter: ' → Add new user, then fill in:',
  androidOneTapTitle: 'Subscribe in one tap',
  androidOneTapPersonal: 'Subscribe to my notifications',
  androidOneTapBroadcast: 'Subscribe to announcements',
  androidFallbackPersonalBefore: "Button didn't open ntfy? Tap ",
  androidFallbackBold: '+',
  androidFallbackPersonalAfter: ' in ntfy, turn on ',
  androidUseServerBold: 'Use another server',
  androidFallbackPersonalEnd: ', paste the server address, then paste:',
  androidFallbackBroadcastBefore: 'Or tap ',
  androidFallbackBroadcastMid: ' again, turn on ',
  androidFallbackBroadcastEnd: ', paste the same server address, then paste:',
  androidCopyTitle: 'Subscribe to your topics',
  androidCopyBefore: 'In ntfy, tap ',
  androidCopyBold: '+',
  androidCopyAfter: ', turn on ',
  androidCopyEnd: ', paste the server address, then paste each topic:',
  androidCopyOnPhoneNote: 'On your phone, this step is a one-tap button instead.',
  channelsSummary: (count: number) => `More notification channels (${count})`,
  channelTopicLabel: (label: string) => `${label} topic`,
  channelOneTap: (label: string) => `Subscribe to ${label}`,
  channelFallbackLabel: (channel: string) => `Channel ${channel}`,
  channelLabelWithId: ({ label, channel }: { label: string; channel: string }) =>
    `${label} (${channel})`,
  iosChannelsIntroBefore:
    'You can also subscribe to some notifications on their own topics. Subscribe to the ones you want: tap ',
  iosChannelsIntroBold: '+',
  iosChannelsIntroAfter: ' again and paste each topic the same way.',
  androidChannelsIntro:
    'You can also subscribe to some notifications on their own topics. Subscribe to the ones you want the same way:',
  androidOneTapChannelsIntro:
    'You can also subscribe to some notifications on their own topics. Tap the ones you want. If a button does not open ntfy, add the topic shown below it the same way as above.',
} as const;
