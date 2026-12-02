import {
    ActionIcon,
    Alert,
    Badge,
    Button,
    type CSSVariablesResolver,
    createTheme,
    Drawer,
    FileInput,
    Menu,
    Modal,
    NativeSelect,
    NavLink,
    Paper,
    SegmentedControl,
    Select,
    Textarea,
    TextInput,
} from '@mantine/core';

import classes from './theme.module.css';

const sans =
    'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
const reading =
    'Charter, "Iowan Old Style", "Palatino Linotype", Georgia, serif';
const mono =
    '"SFMono-Regular", Consolas, "Liberation Mono", ui-monospace, monospace';

// Neutral grays carry the interface. Each hue has one meaning, listed in
// DESIGN.md: accent is unread (and the focus ring), rust is failure, sky is
// a secondary chart series. Selection ("sage") is ink on a gray fill.
const colors = {
    light: {
        canvas: '#f3f3f1',
        paper: '#ffffff',
        paperMuted: '#f3f3f1',
        paperStrong: '#e7e7e4',
        ink: '#1d1d1b',
        muted: '#5b5b57',
        subtle: '#64645f',
        line: '#e2e2de',
        lineStrong: '#c6c6c0',
        accent: '#2456d3',
        sage: '#1d1d1b',
        sageSurface: '#e7e7e4',
        sky: '#5b7488',
        skySurface: '#e6ecf0',
        rust: '#b3261e',
        rustStrong: '#8c1d17',
        rustSurface: '#fbe9e7',
        panel: '#f3f3f1',
        panelText: '#1d1d1b',
        focus: '#2456d3',
        chart1: '#8f8f89',
        chart2: '#5b7488',
        chart3: '#c8860f',
    },
    dark: {
        canvas: '#161615',
        paper: '#1d1d1c',
        paperMuted: '#161615',
        paperStrong: '#2c2c2a',
        ink: '#ececea',
        muted: '#aeaea9',
        subtle: '#a2a29d',
        line: '#2f2f2d',
        lineStrong: '#4a4a47',
        accent: '#86a8ff',
        sage: '#ececea',
        sageSurface: '#2c2c2a',
        sky: '#93abbd',
        skySurface: '#22292e',
        rust: '#ff8f84',
        rustStrong: '#ffb3ab',
        rustSurface: '#3a1f1c',
        panel: '#252524',
        panelText: '#ececea',
        focus: '#86a8ff',
        chart1: '#8a8a85',
        chart2: '#93abbd',
        chart3: '#e0a43a',
    },
} as const;

type SemanticPalette = {
    [Key in keyof (typeof colors)['light']]: string;
};

const semanticVariables = (palette: SemanticPalette) => ({
    '--ds-canvas': palette.canvas,
    '--ds-paper': palette.paper,
    '--ds-paper-muted': palette.paperMuted,
    '--ds-paper-strong': palette.paperStrong,
    '--ds-ink': palette.ink,
    '--ds-muted': palette.muted,
    // Mantine's c="dimmed" defaults to gray.6, which is too light on the
    // canvas. Use the muted ink instead in both color schemes.
    '--mantine-color-dimmed': palette.muted,
    '--ds-subtle': palette.subtle,
    '--ds-line': palette.line,
    '--ds-line-strong': palette.lineStrong,
    '--ds-accent': palette.accent,
    '--ds-accent-border': palette.accent,
    '--ds-accent-surface': `color-mix(in srgb, ${palette.accent} 10%, ${palette.paper})`,
    '--ds-sage': palette.sage,
    '--ds-sage-surface': palette.sageSurface,
    '--ds-sky': palette.sky,
    '--ds-sky-surface': palette.skySurface,
    '--ds-rust': palette.rust,
    '--ds-rust-strong': palette.rustStrong,
    '--ds-rust-surface': palette.rustSurface,
    '--ds-panel': palette.panel,
    '--ds-panel-text': palette.panelText,
    '--ds-focus': palette.focus,
    // Chart series, in order. Neutral carries the main quantity so the
    // accent never stands for anything but unread.
    '--ds-chart-1': palette.chart1,
    '--ds-chart-2': palette.chart2,
    '--ds-chart-3': palette.chart3,
    // Older screens still read the glass tokens. They resolve to a plain
    // surface and line, so no screen draws blur or translucency.
    '--ds-glass-overlay': palette.paper,
    '--ds-glass-line': palette.line,
});

const flat = 'none';
const radius = '4px';

export const cssVariablesResolver: CSSVariablesResolver = () => ({
    variables: {
        '--ds-font-sans': sans,
        '--ds-font-reading': reading,
        '--ds-font-mono': mono,
        '--ds-space-1': '4px',
        '--ds-space-2': '8px',
        '--ds-space-3': '12px',
        '--ds-space-4': '18px',
        '--ds-space-5': '24px',
        '--ds-space-6': '34px',
        '--ds-space-7': '48px',
        // One control radius. The scale names stay so older CSS keeps
        // working; they all resolve to it.
        '--ds-radius-xs': radius,
        '--ds-radius-sm': radius,
        '--ds-radius-md': radius,
        '--ds-radius-lg': radius,
        '--ds-radius-xl': radius,
        '--ds-motion-fast': '120ms',
        '--ds-motion-standard': '180ms',
        '--ds-motion-slow': '240ms',
        '--ds-motion-easing': 'cubic-bezier(0.2, 0, 0, 1)',
        '--ds-font-size-metric': '1.25rem',
        '--ds-prose-width': '42rem',
        '--ds-content-width': '1000px',
        '--ds-shell-width': '1460px',
        '--ds-on-accent': '#ffffff',
        '--ds-glass-blur': '0px',
        '--ds-glass-saturate': '1',
        '--ds-surface-inset': 'var(--ds-paper)',
        '--ds-surface-work': 'var(--ds-paper)',
        '--ds-surface-work-header': 'var(--ds-paper-muted)',
        '--ds-work-line': 'var(--ds-line)',
        // Only floating layers (menus, popovers, dialogs) cast a shadow.
        // The other shadow names stay for older CSS and draw nothing.
        '--ds-shadow-float':
            '0 10px 30px -12px color-mix(in srgb, var(--ds-ink) 30%, transparent), 0 0 0 1px var(--ds-line)',
        '--ds-shadow-inset': flat,
        '--ds-shadow-work': flat,
        '--ds-shadow-control': flat,
        '--ds-shadow-control-hover': flat,
        '--ds-shadow-xs': flat,
        '--ds-shadow-sm': flat,
        '--ds-shadow-md': 'var(--ds-shadow-float)',
        '--ds-shadow-lg': 'var(--ds-shadow-float)',
        '--ds-shadow-xl': 'var(--ds-shadow-float)',
    },
    light: semanticVariables(colors.light),
    dark: semanticVariables(colors.dark),
});

// Accent blue: unread and the primary action.
const blue = [
    '#edf2ff',
    '#dbe4ff',
    '#b5c8fb',
    '#8aa8f6',
    '#6690f2',
    '#4a78e6',
    '#2f63dc',
    '#2456d3',
    '#1b46b0',
    '#14378b',
] as const;
const slate = [
    '#f0f4f7',
    '#e6ecf0',
    '#c9d5de',
    '#a9bccb',
    '#8aa3b6',
    '#6f8ca2',
    '#5b7488',
    '#4a5f70',
    '#3b4c59',
    '#2d3a44',
] as const;
const green = [
    '#eaf7ee',
    '#d3eedb',
    '#a6dcb6',
    '#76c98f',
    '#4fb46e',
    '#36a05a',
    '#2a8a4b',
    '#21743e',
    '#1a5d32',
    '#134726',
] as const;
const amber = [
    '#fff6e5',
    '#feebc6',
    '#fbd68c',
    '#f6bd51',
    '#eea72a',
    '#d98f12',
    '#b5740c',
    '#8f5b0b',
    '#6e460c',
    '#51340b',
] as const;
const red = [
    '#fdeeec',
    '#fbe9e7',
    '#f5c2bd',
    '#ec958d',
    '#e06a60',
    '#d0453b',
    '#b3261e',
    '#8c1d17',
    '#6c1813',
    '#4f130f',
] as const;
const neutral = [
    '#f8f8f7',
    '#f3f3f1',
    '#e7e7e4',
    '#d2d2cd',
    '#b4b4ae',
    '#8f8f89',
    '#64645f',
    '#4b4b47',
    '#333331',
    '#1d1d1b',
] as const;

const inputClassNames = {
    label: classes.inputLabel,
    description: classes.inputDescription,
    input: classes.input,
    error: classes.inputError,
};

const overlayClassNames = {
    content: classes.overlayContent,
    header: classes.overlayHeader,
    body: classes.overlayBody,
    title: classes.overlayTitle,
};

export const theme = createTheme({
    primaryColor: 'blue',
    primaryShade: { light: 7, dark: 3 },
    autoContrast: true,
    luminanceThreshold: 0.45,
    black: colors.light.ink,
    white: colors.light.paper,
    colors: {
        blue,
        green,
        red,
        orange: amber,
        yellow: amber,
        gray: neutral,
        // Older components ask for these names. They map onto the palette
        // above so no extra hue enters the interface.
        sage: blue,
        sky: slate,
        honey: amber,
        rust: red,
        dark: [
            '#ececea',
            '#c9c9c5',
            '#aeaea9',
            '#8a8a85',
            '#4a4a47',
            '#2f2f2d',
            '#252524',
            '#1d1d1c',
            '#161615',
            '#101010',
        ],
    },
    fontFamily: sans,
    fontFamilyMonospace: mono,
    // One short type scale for the app chrome: 12px (xs) is the floor for
    // labels, badges and meta text, 14px (sm) is body and control text,
    // 16px (md) is a section heading, 20px (xl) is a page heading. Article
    // text in the reader keeps its own reading sizes.
    fontSizes: {
        xs: '0.75rem',
        sm: '0.875rem',
        md: '1rem',
        lg: '1.125rem',
        xl: '1.25rem',
    },
    headings: {
        fontFamily: sans,
        fontWeight: '600',
        textWrap: 'balance',
        sizes: {
            h1: { fontSize: '1.25rem', lineHeight: '1.3' },
            h2: { fontSize: '1rem', lineHeight: '1.35' },
            h3: { fontSize: '0.875rem', lineHeight: '1.4' },
            h4: { fontSize: '0.875rem', lineHeight: '1.4' },
            h5: { fontSize: '0.75rem', lineHeight: '1.4' },
            h6: { fontSize: '0.75rem', lineHeight: '1.4' },
        },
    },
    defaultRadius: 'sm',
    radius: { xs: radius, sm: radius, md: radius, lg: radius, xl: radius },
    spacing: { xs: '8px', sm: '12px', md: '18px', lg: '24px', xl: '34px' },
    breakpoints: {
        xs: '30em',
        sm: '43.75em',
        md: '56.25em',
        lg: '75em',
        xl: '90em',
    },
    shadows: {
        xs: flat,
        sm: flat,
        md: 'var(--ds-shadow-float)',
        lg: 'var(--ds-shadow-float)',
        xl: 'var(--ds-shadow-float)',
    },
    respectReducedMotion: true,
    cursorType: 'pointer',
    components: {
        Button: Button.extend({
            defaultProps: { radius: 'sm' },
            // Quiet buttons without an explicit color are ink. The accent
            // stays for unread and the one primary action (DESIGN.md).
            vars: (_theme, props) =>
                props.color === undefined &&
                (props.variant === 'light' || props.variant === 'subtle')
                    ? { root: { '--button-color': 'var(--ds-ink)' } }
                    : { root: {} },
            classNames: {
                root: classes.buttonRoot,
                label: classes.buttonLabel,
                section: classes.buttonSection,
            },
        }),
        ActionIcon: ActionIcon.extend({
            defaultProps: { radius: 'sm' },
            classNames: { root: classes.actionIconRoot },
        }),
        SegmentedControl: SegmentedControl.extend({
            defaultProps: { radius: 'sm', withItemsBorders: false },
            classNames: {
                root: classes.segmentedRoot,
                label: classes.segmentedLabel,
                indicator: classes.segmentedIndicator,
            },
        }),
        Paper: Paper.extend({
            defaultProps: { radius: 'sm' },
            classNames: { root: classes.paperRoot },
        }),
        Alert: Alert.extend({
            defaultProps: { radius: 'sm', variant: 'light' },
            classNames: {
                root: classes.alertRoot,
                title: classes.alertTitle,
                message: classes.alertMessage,
            },
        }),
        Badge: Badge.extend({
            defaultProps: { radius: 'sm', variant: 'light' },
            classNames: { root: classes.badgeRoot, label: classes.badgeLabel },
        }),
        TextInput: TextInput.extend({ classNames: inputClassNames }),
        Textarea: Textarea.extend({ classNames: inputClassNames }),
        NativeSelect: NativeSelect.extend({ classNames: inputClassNames }),
        FileInput: FileInput.extend({ classNames: inputClassNames }),
        Select: Select.extend({
            classNames: {
                ...inputClassNames,
                dropdown: classes.dropdown,
                option: classes.option,
            },
        }),
        NavLink: NavLink.extend({
            classNames: {
                root: classes.navLinkRoot,
                label: classes.navLinkLabel,
                description: classes.navLinkDescription,
                section: classes.navLinkSection,
            },
        }),
        Menu: Menu.extend({
            classNames: {
                dropdown: classes.dropdown,
                item: classes.menuItem,
                divider: classes.divider,
            },
        }),
        Modal: Modal.extend({ classNames: overlayClassNames }),
        Drawer: Drawer.extend({ classNames: overlayClassNames }),
    },
});
