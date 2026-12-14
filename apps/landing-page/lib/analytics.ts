/**
 * PostHog event name constants for the landing page.
 *
 * Always import from here instead of writing raw strings.
 * Typos become compile errors, renames are a one-line change.
 */
export const EVENTS = {
  // Page / section visibility
  SECTION_VIEWED: 'section_viewed',
  DOWNLOAD_PAGE_VIEWED: 'download_page_viewed',
  JOIN_PAGE_VIEWED: 'join_page_viewed',

  // CTA interactions
  CTA_CLICKED: 'cta_clicked',
  DOWNLOAD_CLICKED: 'download_clicked',
  GITHUB_CLICKED: 'github_clicked',
  DOCS_CLICKED: 'docs_clicked',
  AGENT_PROMPT_COPIED: 'agent_prompt_copied',
  WAITLIST_OPENED: 'waitlist_opened',
  WAITLIST_SUBMITTED: 'waitlist_submitted',
  WAITLIST_PROFILE_SUBMITTED: 'waitlist_profile_submitted',

  // Cal booking
  CALL_EMBED_OPENED: 'call_embed_opened',
  CALL_BOOKED: 'call_booked',

  // Nav
  NAV_LINK_CLICKED: 'nav_link_clicked',
  NAV_MENU_TOGGLED: 'nav_menu_toggled',

  // Demo flow
  DEMO_STARTED: 'demo_started',
  DEMO_TOKEN_GENERATED: 'demo_token_generated',
  DEMO_TO_ONBOARDING: 'demo_to_onboarding',
} as const;

export type EventName = (typeof EVENTS)[keyof typeof EVENTS];
