/** Keeps recent request IDs in arrival order and retains IDs while their work is pending. */
export class ActionRequestIds {
  private readonly entries = new Map<string, 'pending' | 'settled'>();

  constructor(private readonly capacity: number) {}

  has(id: string): boolean {
    return this.entries.has(id);
  }

  claim(id: string): boolean {
    if (this.entries.has(id)) return false;
    if (this.entries.size >= this.capacity) {
      for (const [oldest, state] of this.entries) {
        if (state === 'pending') continue;
        this.entries.delete(oldest);
        break;
      }
      if (this.entries.size >= this.capacity) return false;
    }
    this.entries.set(id, 'pending');
    return true;
  }

  settle(id: string): void {
    if (this.entries.has(id)) this.entries.set(id, 'settled');
  }
}
