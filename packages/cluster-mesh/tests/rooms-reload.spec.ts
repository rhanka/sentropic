import { beforeEach, describe, expect, it } from 'vitest';
import { Network, Service, World, type Page } from './fixtures/rooms/world.js';

// A page that is loaded again, by itself or by its player (N1). The app keeps its ticket and `life` in a storage that can fail,
// and says `take` in two cases only: the ticket comes from the address, or the player has pressed "play here".

let world: World; let service: Service; let calm: Network; let ticket: string;
beforeEach(() => { world = new World(6); service = new Service(world); calm = new Network(world); ticket = service.ticket(service.room()); });

interface Record { ticket: string; life?: string | undefined }
/** All that the app does. `link`: the page has been opened by the link; without it, it has been loaded again. */
class App {
  page: Page | undefined; private gone = false;
  constructor(private readonly net: Network, private readonly kept: { record?: Record; off?: boolean }, private readonly link?: string) { this.start(link !== undefined); }
  private start(take: boolean): void {
    if (this.link !== undefined && !this.kept.off && !this.kept.record) this.kept.record = { ticket: this.link };
    const record = this.kept.record ?? (this.link === undefined ? undefined : { ticket: this.link });
    if (!record) return;
    const page = service.connect(this.net, record.ticket, { take, ...(record.life === undefined ? {} : { life: record.life }) }); this.page = page;
    page.channel.onState((state) => { if (state === 'open' && !this.gone && !this.kept.off) this.kept.record = { ticket: record.ticket, life: page.channel.place!.life }; });
  }
  /** "Play here". */
  here(): void { this.start(true); }
  /** The browser drops the page; the service hears it only if the network lets it pass. */
  leave(): void { this.gone = true; this.page?.channel.close(); }
  all = (): string => this.page?.all() ?? 'asks for the link';
}

describe('rooms: a page loaded again', () => {
  it('should keep the tablet in play when the phone, which was told nothing, is loaded again by itself (N1)', () => {
    const lift = new Network(world); const kept = {}; const phone = new App(lift, kept, ticket); world.advance(300);
    lift.silence(20_000); const tablet = new App(calm, {}, ticket); world.advance(300);
    phone.leave(); const again = new App(lift, kept); world.advance(30_000);
    expect([again.all().split(', ').at(-1), tablet.all()]).toEqual(['closed 4002', 'open']);
    again.here(); world.advance(300);
    expect([again.all(), tablet.all()]).toEqual(['open', 'open, closed 4002']);
  });

  it('should give the seat back at once to the phone that has it, while its former page still looks alive', () => {
    const wifi = new Network(world); const kept = {}; const phone = new App(wifi, kept, ticket); world.advance(300);
    wifi.silence(60_000); phone.leave(); const again = new App(new Network(world), kept); world.advance(150);
    expect(again.all()).toBe('open');
  });

  it('should ask for the link again when nothing could be kept', () => {
    const kept = { off: true }; const page = new App(calm, kept, ticket); world.advance(300); page.leave();
    expect(new App(calm, kept).all()).toBe('asks for the link');
    const linked = new App(calm, kept, ticket); world.advance(300); expect(linked.all()).toBe('open');
  });

  it('should refuse a page that never knew under which name it has the seat, until its player presses', () => {
    const net = new Network(world); const kept: { record?: Record } = {}; const page = new App(net, kept, ticket);
    world.advance(5_000, () => service.engine.measures().rooms === 1); net.silence(300); page.leave(); // the first answer is lost
    expect(kept.record?.life).toBeUndefined();
    const again = new App(net, kept); world.advance(5_000); expect(again.all()).toBe('closed 4002');
    again.here(); world.advance(300); expect(again.all()).toBe('open');
  });

  it('should find the seat again by its name alone when the first answer is lost and the request has lapsed', () => {
    const net = new Network(world); const page = new App(net, {}, ticket);
    world.advance(5_000, () => service.engine.measures().rooms === 1); net.silence(40_000); world.advance(50_000);
    expect(page.all().split(', ').at(-1)).toBe('open');
  });

  it('should let the request of a link opened without network lapse after 30 s', () => {
    const lift = new Network(world); lift.silence(35_000); const phone = new App(lift, {}, ticket); world.advance(200);
    const tablet = new App(calm, {}, ticket); world.advance(60_000);
    expect([phone.all().split(', ').at(-1), tablet.all()]).toEqual(['closed 4002', 'open']);
  });

  it('should give the seat to the last of two tabs that was opened on purpose, and not to a reload of the other', () => {
    const one = {}; const first = new App(calm, one, ticket); world.advance(300); const second = new App(calm, {}, ticket); world.advance(300);
    expect([first.all(), second.all()]).toEqual(['open, closed 4002', 'open']);
    const again = new App(calm, one); world.advance(300); expect([again.all(), second.all()]).toEqual(['closed 4002', 'open']);
    const third = new App(calm, { ...one }, ticket); world.advance(300); expect([third.all(), second.all()]).toEqual(['open', 'open, closed 4002']);
  });

  it('should never let two pages with one record alternate: the newest connection has the seat, for good', () => {
    const kept = {}; const opened = new App(calm, kept, ticket); world.advance(300); opened.leave(); world.advance(300);
    const one = new App(calm, kept); world.advance(300); const two = new App(calm, kept); world.advance(120_000);
    expect([one.all(), two.all()]).toEqual(['open, closed 4002', 'open']);
    expect([one.page!.sockets.length, two.page!.sockets.length]).toEqual([1, 1]);
  });

  it('should give the seat once to a page with the same record that was cut without hearing `replaced`, and tell the other one', () => {
    const kept = {}; const lift = new Network(world); const opened = new App(calm, kept, ticket); world.advance(300); opened.leave(); world.advance(300);
    const one = new App(lift, kept); world.advance(300);
    lift.silence(20_000); world.advance(100); const two = new App(calm, kept); world.advance(300);
    expect([one.all(), two.all()]).toEqual(['open', 'open']); // the first one was told, and has not heard it
    one.page!.cut(); world.advance(120_000);
    expect([one.all(), two.all()]).toEqual(['open, lost, open', 'open, closed 4002']);
  });

  it('should ignore a kept `life` that is not one', () => {
    const page = service.connect(calm, ticket, { take: true, life: '{"not":"a life"}' }); world.advance(300);
    expect(page.all()).toBe('open');
  });
});
