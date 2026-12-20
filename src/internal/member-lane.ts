/** The queue lane of one member's background work; the only place it is built. */
export function memberLane(memberId: string): string {
  return `member:${memberId}`;
}
