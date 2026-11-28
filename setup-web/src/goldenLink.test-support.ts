// Test-only: the golden setup link from the setup-page-extra-channels plan. This is exactly
// what Go's url.Values.Encode() produces (keys sorted, space as `+`, `:` as `%3A`), so the
// apps repo can assert the same string byte for byte. Never import this from app code.
export const GOLDEN_SETUP_LINK =
  'https://notifs-setup.4irl.app/?app=apps_birthdays&channel=k12%3AAnniversary&channel=k3%3AOther+kinds&name=Dates&return=https%3A%2F%2Fdates.4irl.app%2F&user=u_v4sf4e5teivpe3zi';
