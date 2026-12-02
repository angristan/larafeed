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

// Warm paper and sand carry the interface. Each hue has one meaning, listed
// in DESIGN.md: accent (terracotta) is unread and the focus ring, rust is
// failure, sky is a secondary chart series. Primary actions are warm ink,
// and selection ("sage") is ink on a sand fill.
const colors = {
    light: {
        canvas: '#f1ede5',
        paper: '#fffdf9',
        paperMuted: '#f1ede5',
        paperStrong: '#e6dfd3',
        ink: '#29241f',
        muted: '#625a52',
        subtle: '#6b625a',
        line: '#e4ddd1',
        lineStrong: '#c6baab',
        sky: '#55707b',
        skySurface: '#e3ebec',
        rust: '#a8382c',
        rustStrong: '#842a21',
        rustSurface: '#f8e6e1',
        panel: '#f1ede5',
        panelText: '#29241f',
        chart1: '#958a7d',
        chart2: '#55707b',
        chart3: '#c8860f',
        accent: '#a64f31',
        sage: '#29241f',
        sageSurface: '#e6dfd3',
        focus: '#a64f31',
    },
    dark: {
        canvas: '#171412',
        paper: '#1f1b18',
        paperMuted: '#171412',
        paperStrong: '#2f2924',
        ink: '#f2ebe1',
        muted: '#b9ad9f',
        subtle: '#aa9d8f',
        line: '#352e28',
        lineStrong: '#51473f',
        sky: '#93b2bc',
        skySurface: '#1d2a2e',
        rust: '#f2917f',
        rustStrong: '#ffb3a5',
        rustSurface: '#3d221d',
        panel: '#28231f',
        panelText: '#f2ebe1',
        chart1: '#8f8478',
        chart2: '#93b2bc',
        chart3: '#e0a43a',
        accent: '#e39272',
        sage: '#f2ebe1',
        sageSurface: '#2f2924',
        focus: '#e39272',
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

// Primary actions: warm ink. Light mode uses shade 7 (hover 8). Dark mode
// uses shade 3 (hover 4), so those two shades are cream, out of order.
const ink = [
    '#f7f3ec',
    '#ede7dd',
    '#ddd5c8',
    '#efe7db',
    '#ddd3c5',
    '#6b625a',
    '#4f4741',
    '#29241f',
    '#1f1b17',
    '#15120f',
] as const;
// Accent: unread marks and the focus ring. Shade 7 is --ds-accent in light
// mode, shade 3 in dark mode.
const terracotta = [
    '#fbefe9',
    '#f6ddd2',
    '#ecbaa6',
    '#e39272',
    '#d97c5a',
    '#c96a47',
    '#b85d3c',
    '#a64f31',
    '#873f27',
    '#68301e',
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
    '#fbf9f5',
    '#f1ede5',
    '#e6dfd3',
    '#d3cabd',
    '#b8ad9f',
    '#958a7d',
    '#6b625a',
    '#4f4741',
    '#36302b',
    '#29241f',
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
    primaryColor: 'ink',
    primaryShade: { light: 7, dark: 3 },
    autoContrast: true,
    luminanceThreshold: 0.45,
    black: colors.light.ink,
    white: colors.light.paper,
    colors: {
        ink,
        terracotta,
        green,
        red,
        orange: amber,
        yellow: amber,
        gray: neutral,
        // Older components ask for these names. They map onto the palette
        // above so no extra hue enters the interface.
        sage: ink,
        sky: slate,
        honey: amber,
        rust: red,
        dark: [
            '#f2ebe1',
            '#cfc4b6',
            '#b9ad9f',
            '#958a7d',
            '#51473f',
            '#352e28',
            '#28231f',
            '#1f1b18',
            '#171412',
            '#110f0d',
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
            // is only for unread (DESIGN.md).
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
