// Addresses of the live room's pages, for links between the companion, the control room, and the participant view.

const w = (workshopId: string): string => `/w/${encodeURIComponent(workshopId)}`;

/** The facilitators' control room. */
export const roomHref = (workshopId: string): string => `${w(workshopId)}/room`;

/** The participant view. */
export const participantHref = (workshopId: string): string => `${w(workshopId)}/p`;

/** The companion's Log, open on one table. */
export const logTableHref = (workshopId: string, tableId: string): string =>
  `${w(workshopId)}/log?table=${encodeURIComponent(tableId)}`;
