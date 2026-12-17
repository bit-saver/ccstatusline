import { render } from 'ink';
import { PassThrough } from 'node:stream';
import React from 'react';
import stripAnsi from 'strip-ansi';
import {
    describe,
    expect,
    it,
    vi
} from 'vitest';

import { DEFAULT_SETTINGS } from '../../../types/Settings';
import type { WidgetItem } from '../../../types/Widget';
import {
    letReactCatchUp,
    waitFor
} from '../../__tests__/helpers/wait-for-ink';
import {
    ColorMenu,
    type ColorMenuProps
} from '../ColorMenu';

class MockTtyStream extends PassThrough {
    isTTY = true;
    columns = 160;
    rows = 40;

    setRawMode() {
        return this;
    }

    ref() {
        return this;
    }

    unref() {
        return this;
    }
}

interface CapturedWriteStream extends NodeJS.WriteStream { getOutput: () => string }

function createMockStdin(): NodeJS.ReadStream {
    return new MockTtyStream() as unknown as NodeJS.ReadStream;
}

function createMockStdout(): CapturedWriteStream {
    const stream = new MockTtyStream();
    const chunks: string[] = [];

    stream.on('data', (chunk: Buffer | string) => {
        chunks.push(chunk.toString());
    });

    return Object.assign(stream as unknown as NodeJS.WriteStream, {
        getOutput() {
            return chunks.join('');
        }
    });
}

function renderColorMenu(widgets: WidgetItem[], props: Partial<ColorMenuProps> = {}) {
    const stdin = createMockStdin();
    const stdout = createMockStdout();
    const stderr = createMockStdout();
    const onUpdate = vi.fn<ColorMenuProps['onUpdate']>();
    const onBack = vi.fn<ColorMenuProps['onBack']>();
    const instance = render(
        React.createElement(ColorMenu, {
            widgets,
            settings: DEFAULT_SETTINGS,
            onUpdate,
            onBack,
            ...props
        }),
        {
            stdin,
            stdout,
            stderr,
            debug: true,
            exitOnCtrlC: false,
            patchConsole: false
        }
    );

    return {
        stdin,
        onUpdate,
        onBack,
        latestFrame: () => stripAnsi(stdout.getOutput().split('Configure Colors').at(-1) ?? ''),
        cleanup: () => {
            instance.unmount();
            instance.cleanup();
            stdin.destroy();
            stdout.destroy();
            stderr.destroy();
        }
    };
}

describe('ColorMenu', () => {
    it('keeps bold and dim indicators on the current-style row', async () => {
        const stdin = createMockStdin();
        const stdout = createMockStdout();
        const stderr = createMockStdout();
        const widgets: WidgetItem[] = [
            { id: '1', type: 'cache-hit-rate' },
            {
                id: '2',
                type: 'cache-read',
                color: 'hex:ABB2BF',
                backgroundColor: 'bgBrightBlack',
                bold: true,
                dim: 'parens'
            },
            { id: '3', type: 'cache-write' },
            { id: '4', type: 'tokens-cached' }
        ];

        const instance = render(
            React.createElement(ColorMenu, {
                widgets,
                settings: {
                    ...DEFAULT_SETTINGS,
                    colorLevel: 3,
                    powerline: {
                        ...DEFAULT_SETTINGS.powerline,
                        enabled: true
                    }
                },
                onUpdate: vi.fn(),
                onBack: vi.fn()
            }),
            {
                stdin,
                stdout,
                stderr,
                debug: true,
                exitOnCtrlC: false,
                patchConsole: false
            }
        );

        const latestFrame = () => stdout.getOutput().split('Configure Colors').at(-1) ?? '';

        try {
            await waitFor(() => {
                expect(stripAnsi(latestFrame())).toContain('▶  1: Cache Hit Rate');
            });
            stdin.write('\x1B[B');
            await waitFor(() => {
                expect(stripAnsi(latestFrame())).toContain('▶  2: Cache Read');
            });

            const currentStyleLine = latestFrame()
                .split('\n')
                .find(line => line.includes('Current foreground')) ?? '';

            expect(currentStyleLine).toContain('[BOLD] [DIM ()]');
        } finally {
            instance.unmount();
            instance.cleanup();
            stdin.destroy();
            stdout.destroy();
            stderr.destroy();
        }
    });

    it('ignores digit keys instead of selecting the Back entry', async () => {
        const menu = renderColorMenu([
            { id: '1', type: 'model' },
            { id: '2', type: 'version' }
        ]);

        try {
            await waitFor(() => {
                expect(menu.latestFrame()).toContain('▶  1: Model');
            });

            // 3 is the Back entry's position. A digit changes nothing on screen, so let Ink
            // read it on its own before the arrow that shows the menu kept reading keys
            menu.stdin.write('3');
            await letReactCatchUp();
            menu.stdin.write('\x1B[B');
            await waitFor(() => {
                expect(menu.latestFrame()).toContain('▶  2: Version');
            });
            expect(menu.onBack).not.toHaveBeenCalled();

            menu.stdin.write('\x1B[B');
            await waitFor(() => {
                expect(menu.latestFrame()).toContain('▶  ← Back');
            });
            menu.stdin.write('\r');
            await waitFor(() => {
                expect(menu.onBack).toHaveBeenCalledTimes(1);
            });
        } finally {
            menu.cleanup();
        }
    });

    it('moves the highlight to the first widget when hiding the highlighted separator', async () => {
        const onSelectedIndexChange = vi.fn<NonNullable<ColorMenuProps['onSelectedIndexChange']>>();
        const menu = renderColorMenu([
            { id: '1', type: 'model' },
            { id: '2', type: 'separator' },
            { id: '3', type: 'version' }
        ], { onSelectedIndexChange });

        try {
            await waitFor(() => {
                expect(menu.latestFrame()).toContain('(s)how separators:OFF');
            });

            menu.stdin.write('s');
            await waitFor(() => {
                expect(menu.latestFrame()).toContain('(s)how separators:ON');
            });
            menu.stdin.write('\x1B[B');
            await waitFor(() => {
                expect(menu.latestFrame()).toContain('▶  2: Separator');
            });
            menu.stdin.write('s');
            await waitFor(() => {
                expect(menu.latestFrame()).toContain('(s)how separators:OFF');
            });

            expect(menu.latestFrame()).toContain('▶  1: Model');
            expect(onSelectedIndexChange).toHaveBeenLastCalledWith(0);
            expect(menu.latestFrame()).toContain('Current foreground');

            menu.stdin.write('b');
            await waitFor(() => {
                expect(menu.onUpdate).toHaveBeenCalled();
            });
            expect(menu.onUpdate.mock.calls[0]?.[0]?.[0]).toMatchObject({ id: '1', bold: true });
        } finally {
            menu.cleanup();
        }
    });

    it('explains which text the foreground still colors when a widget sets some colors itself', async () => {
        const renderMenu = async (widget: WidgetItem) => {
            const stdin = createMockStdin();
            const stdout = createMockStdout();
            const stderr = createMockStdout();
            const instance = render(
                React.createElement(ColorMenu, {
                    widgets: [widget],
                    settings: DEFAULT_SETTINGS,
                    onUpdate: vi.fn(),
                    onBack: vi.fn()
                }),
                { stdin, stdout, stderr, debug: true, exitOnCtrlC: false, patchConsole: false }
            );

            try {
                await waitFor(() => {
                    expect(stripAnsi(stdout.getOutput())).toContain('▶  1: Thinking Effort');
                });
                return stripAnsi(stdout.getOutput().split('Configure Colors').at(-1) ?? '');
            } finally {
                instance.unmount();
                instance.cleanup();
                stdin.destroy();
                stdout.destroy();
                stderr.destroy();
            }
        };

        const levelColored = await renderMenu({ id: '1', type: 'thinking-effort', metadata: { levelColors: 'true' } });
        const singleColored = await renderMenu({ id: '1', type: 'thinking-effort' });

        expect(levelColored).toContain('sets some of its own colors');
        expect(singleColored).not.toContain('sets some of its own colors');
    });

    it('switches to the items editor on Tab', async () => {
        const onSwitchToItems = vi.fn<NonNullable<ColorMenuProps['onSwitchToItems']>>();
        const menu = renderColorMenu([{ id: '1', type: 'cache-hit-rate' }], { onSwitchToItems });

        try {
            await waitFor(() => {
                expect(menu.latestFrame()).toContain('▶  1: Cache Hit Rate');
            });
            expect(menu.latestFrame()).toContain('Tab edit items, ESC to go back');
            menu.stdin.write('\t');
            await waitFor(() => {
                expect(onSwitchToItems).toHaveBeenCalledTimes(1);
            });
        } finally {
            menu.cleanup();
        }
    });

    it('does not switch to items while the clear-all confirmation is open', async () => {
        const onSwitchToItems = vi.fn<NonNullable<ColorMenuProps['onSwitchToItems']>>();
        const menu = renderColorMenu([{ id: '1', type: 'cache-hit-rate' }], { onSwitchToItems });

        try {
            await waitFor(() => {
                expect(menu.latestFrame()).toContain('▶  1: Cache Hit Rate');
            });
            menu.stdin.write('c');
            await waitFor(() => {
                expect(menu.latestFrame()).toContain('Confirm Clear All Colors');
            });

            // Tab changes nothing on screen, so let Ink read it on its own before Esc
            menu.stdin.write('\t');
            await letReactCatchUp();
            menu.stdin.write('\x1B');
            await waitFor(() => {
                expect(menu.latestFrame()).toContain('▶  1: Cache Hit Rate');
            });
            expect(onSwitchToItems).not.toHaveBeenCalled();
        } finally {
            menu.cleanup();
        }
    });

    it('goes back to the items editor on Tab when the line has no colorable widgets', async () => {
        const onSwitchToItems = vi.fn<NonNullable<ColorMenuProps['onSwitchToItems']>>();
        const menu = renderColorMenu([], { onSwitchToItems });

        try {
            await waitFor(() => {
                expect(menu.latestFrame()).toContain('No colorable widgets');
            });
            menu.stdin.write('\t');
            await waitFor(() => {
                expect(onSwitchToItems).toHaveBeenCalledTimes(1);
            });
            expect(menu.onBack).not.toHaveBeenCalled();
        } finally {
            menu.cleanup();
        }
    });

    it('starts on the widget at the given index and reports each widget highlighted', async () => {
        const onSelectedIndexChange = vi.fn<NonNullable<ColorMenuProps['onSelectedIndexChange']>>();
        const menu = renderColorMenu([
            { id: '1', type: 'model' },
            { id: '2', type: 'separator' },
            { id: '3', type: 'version' }
        ], { initialSelectedIndex: 2, onSelectedIndexChange });

        try {
            await waitFor(() => {
                expect(menu.latestFrame()).toContain('▶  2: Version');
            });
            menu.stdin.write('\x1B[A');
            await waitFor(() => {
                expect(menu.latestFrame()).toContain('▶  1: Model');
            });
            expect(onSelectedIndexChange).toHaveBeenLastCalledWith(0);

            // Back isn't a widget, so the one it was reached from stays reported
            menu.stdin.write('\x1B[A');
            await waitFor(() => {
                expect(menu.latestFrame()).toContain('▶  ← Back');
            });
            expect(onSelectedIndexChange).toHaveBeenLastCalledWith(0);

            menu.stdin.write('\x1B[A');
            await waitFor(() => {
                expect(menu.latestFrame()).toContain('▶  2: Version');
            });
            expect(onSelectedIndexChange).toHaveBeenLastCalledWith(2);
        } finally {
            menu.cleanup();
        }
    });

    it.each([
        { name: 'the next listed widget', initialSelectedIndex: 1, expected: '▶  2: Version' },
        { name: 'the last one when none follow', initialSelectedIndex: 4, expected: '▶  3: Git Branch' }
    ])('starts on $name for a widget it doesn\'t list, without reporting it', async ({ initialSelectedIndex, expected }) => {
        const onSelectedIndexChange = vi.fn<NonNullable<ColorMenuProps['onSelectedIndexChange']>>();
        const menu = renderColorMenu([
            { id: '1', type: 'model' },
            { id: '2', type: 'separator' },
            { id: '3', type: 'version' },
            { id: '4', type: 'git-branch' },
            { id: '5', type: 'separator' }
        ], { initialSelectedIndex, onSelectedIndexChange });

        try {
            await waitFor(() => {
                expect(menu.latestFrame()).toContain(expected);
            });
            expect(onSelectedIndexChange).not.toHaveBeenCalled();
        } finally {
            menu.cleanup();
        }
    });
});
