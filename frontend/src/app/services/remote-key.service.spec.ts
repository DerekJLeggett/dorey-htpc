import {
  REMOTE_ACTIONS,
  dispatchRemoteAction,
  isRemoteAction,
  isRemoteControlPage,
  remoteKeyName,
} from './remote-key.service';

// A press from the phone is only useful if it comes out as the key the app
// already understands: these pin the exact DOM names (changing one changes what
// the whole key pipeline sees) and the "did anything claim it" handshake every
// handler in the app uses.

describe('remoteKeyName', () => {
  it('sends the keys a TV or a remapped tuner remote sends', () => {
    expect(remoteKeyName('up')).toBe('ArrowUp');
    expect(remoteKeyName('down')).toBe('ArrowDown');
    expect(remoteKeyName('left')).toBe('ArrowLeft');
    expect(remoteKeyName('right')).toBe('ArrowRight');
    expect(remoteKeyName('enter')).toBe('Enter');
    expect(remoteKeyName('back')).toBe('Escape');
    expect(remoteKeyName('home')).toBe('Home');
    expect(remoteKeyName('play_pause')).toBe('MediaPlayPause');
    expect(remoteKeyName('stop')).toBe('MediaStop');
    // CC and the channel list: KEY_SUBTITLE/KEY_MENU have no keysym of their
    // own, which is why scripts/ir-remote-keymap.sh maps them to F2/F3.
    expect(remoteKeyName('captions')).toBe('F2');
    expect(remoteKeyName('guide')).toBe('F3');
    expect(remoteKeyName('volume_up')).toBe('AudioVolumeUp');
    expect(remoteKeyName('volume_down')).toBe('AudioVolumeDown');
    expect(remoteKeyName('mute')).toBe('AudioVolumeMute');
  });

  it('covers every action exactly once, and nothing else', () => {
    expect(new Set(REMOTE_ACTIONS).size).toBe(REMOTE_ACTIONS.length);
    // 4-way + OK, Back, Home, transport, CC/list, and the volume rocker — the
    // whole vocabulary app.ts derives from a key event.
    expect(REMOTE_ACTIONS.length).toBe(14);
  });
});

describe('isRemoteAction', () => {
  it('accepts the vocabulary and refuses anything that could type', () => {
    expect(isRemoteAction('up')).toBe(true);
    expect(isRemoteAction('volume_down')).toBe(true);
    // Not a remote button: a letter, a raw key name, an injection attempt.
    expect(isRemoteAction('a')).toBe(false);
    expect(isRemoteAction('F2')).toBe(false);
    expect(isRemoteAction('toString')).toBe(false);
    expect(isRemoteAction('')).toBe(false);
  });
});

describe('isRemoteControlPage', () => {
  it('spots the remote page itself, so it never presses its own buttons', () => {
    expect(isRemoteControlPage('/remote')).toBe(true);
    expect(isRemoteControlPage('/remote/')).toBe(true);
    expect(isRemoteControlPage('/iptv')).toBe(false);
    expect(isRemoteControlPage('/remotely')).toBe(false);
    expect(isRemoteControlPage('/')).toBe(false);
  });
});

describe('dispatchRemoteAction', () => {
  const onKey = (fn: (e: KeyboardEvent) => void): (() => void) => {
    const handler = (event: Event) => fn(event as KeyboardEvent);
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  };

  it('arrives as a bubbling, cancelable keydown on the page', () => {
    const seen: KeyboardEvent[] = [];
    const off = onKey((event) => seen.push(event));
    try {
      dispatchRemoteAction('down');
    } finally {
      off();
    }
    expect(seen).toHaveLength(1);
    expect(seen[0].key).toBe('ArrowDown');
    expect(seen[0].code).toBe('ArrowDown');
    expect(seen[0].bubbles).toBe(true);
    expect(seen[0].cancelable).toBe(true);
  });

  it('reports whether a handler claimed the key', () => {
    // Nothing listening: the press did nothing, and the caller can say so.
    expect(dispatchRemoteAction('enter')).toBe(false);

    // The app's own handshake: a player that owns the key prevents default.
    const claimer = (event: Event) => event.preventDefault();
    document.addEventListener('keydown', claimer);
    try {
      expect(dispatchRemoteAction('enter')).toBe(true);
    } finally {
      document.removeEventListener('keydown', claimer);
    }
  });

  it('reaches a specific element when one is given', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const seen: string[] = [];
    const handler = (event: Event) => seen.push((event as KeyboardEvent).key);
    host.addEventListener('keydown', handler);
    try {
      expect(dispatchRemoteAction('back', host)).toBe(false);
      expect(seen).toEqual(['Escape']);
    } finally {
      host.removeEventListener('keydown', handler);
      host.remove();
    }
  });
});
