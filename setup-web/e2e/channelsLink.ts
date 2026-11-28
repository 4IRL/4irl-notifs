// The golden setup link on the local path, written out literally on purpose: it is the URL
// contract, so it must not be computed with the helpers the page uses. A plain module with
// no Playwright or node imports so the node-config Vitest drift test can import it.
export const CHANNELS_LINK =
  '/?app=apps_birthdays&channel=k12%3AAnniversary&channel=k3%3AOther+kinds&name=Dates&return=https%3A%2F%2Fdates.4irl.app%2F&user=u_v4sf4e5teivpe3zi';
