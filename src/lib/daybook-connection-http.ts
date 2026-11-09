import { apiError, json, requireOwner } from './auth';
import { getDaybookConnectionStatus } from './daybook-connection';

/** This route only reads saved metadata. Visiting the page never renews a grant. */
export function createDaybookConnectionStatusHandler(status = getDaybookConnectionStatus) {
  return async (request: Request) => {
    try { return json(await status(await requireOwner(request))); }
    catch (error) { return apiError(error); }
  };
}
