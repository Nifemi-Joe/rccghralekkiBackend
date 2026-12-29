// src/config/permissions.ts
// Module-level access control model. Roles get sensible defaults; churches can
// override per role, grant extra access to a group/department (e.g. Ushering →
// attendance, Finance department → financials) or to an individual user.

export const MODULES = [
    'dashboard',
    'members',
    'first_timers',
    'follow_up',
    'groups',
    'families',
    'events',
    'attendance',
    'service_reports',
    'celebrations',
    'communication',
    'wallet',
    'financials',
    'reports',
    'approvals',
    'audit_logs',
    'privacy',
    'settings',
    'access_control',
    'marketplace',
    'fellowships',
    'testimonies',
    'website',
    'kids_checkin',
    'welfare',
    'records',
    'care_alerts',
    'rotas',
    'structure',
    'classes',
    'surveys',
    'sermons',
    'devotionals',
    'prayer',
    'displays',
    'spending',
    'bookings',
] as const;

export type Module = (typeof MODULES)[number];

export const ACTIONS = ['view', 'create', 'edit', 'delete', 'approve', 'export'] as const;
export type Action = (typeof ACTIONS)[number];

export type Permission = Record<Action, boolean>;
export type PermissionMap = Record<Module, Permission>;

export const MODULE_LABELS: Record<Module, { label: string; description: string }> = {
    dashboard: { label: 'Dashboard', description: 'Overview, highlights and live counts' },
    members: { label: 'Members', description: 'Member records and profiles' },
    first_timers: { label: 'First Timers', description: 'Visitors and conversion' },
    follow_up: { label: 'Follow-up', description: 'Follow-up team, assignments and messages' },
    groups: { label: 'Groups & Departments', description: 'Cell groups, units and departments' },
    families: { label: 'Families', description: 'Family units' },
    events: { label: 'Events', description: 'Services, programmes, registrations, absences and updates' },
    attendance: { label: 'Attendance', description: 'Check-in, attendance records and insights' },
    service_reports: { label: 'Service Reports', description: 'Per-service reports' },
    celebrations: { label: 'Celebrations', description: 'Birthdays, anniversaries and automated greetings' },
    communication: { label: 'Communication', description: 'SMS, email and WhatsApp' },
    wallet: { label: 'Wallet', description: 'Messaging units, purchases and usage' },
    financials: { label: 'Financials', description: 'Offerings, expenses, accounts, budgets' },
    reports: { label: 'Reports', description: 'Church-wide analytics and exports' },
    approvals: { label: 'Approvals', description: 'Maker-checker queue' },
    audit_logs: { label: 'Audit Logs', description: 'Immutable activity trail' },
    privacy: { label: 'Privacy & Data Protection', description: 'Consent, data subject requests (NDPA/GDPR)' },
    settings: { label: 'Church Settings', description: 'Church profile and configuration' },
    access_control: { label: 'Access Control', description: 'Who can see and do what' },
    marketplace: { label: 'Marketplace (admin)', description: 'Vendor approvals, product moderation, fees and all orders. Every member can browse, buy and sell without this.' },
    fellowships: { label: 'House Fellowships (admin)', description: 'Create fellowships, assign leaders, see every roster. Leaders manage their own fellowship without this.' },
    testimonies: { label: 'Testimonies (moderation)', description: 'Approve, feature and publish testimonies. Every member can share one without this.' },
    website: { label: 'Church Website', description: 'Website settings and content; approve content sent in by ministry leaders' },
    kids_checkin: { label: "Children's Check-in", description: 'Check children in and out, print security labels, see allergy notes' },
    welfare: { label: 'Welfare & Benevolence', description: 'Review welfare requests. "Approve" = committee vote; "Edit" = record payments. Members can always apply for themselves.' },
    records: { label: 'Registers & Certificates', description: 'Dedication, baptism, wedding and membership registers and certificates' },
    care_alerts: { label: 'Care Alerts', description: 'Absence, giving and fellowship drop alerts. Leaders always see alerts assigned to them.' },
    rotas: { label: 'Volunteer Rotas', description: 'Teams, shifts and assignments. Volunteers always see and answer their own shifts.' },
    structure: { label: 'Church Structure', description: 'Parish, area, zone and province tree with roll-up reports' },
    classes: { label: 'Classes', description: 'Baptismal class, School of Disciples, Workers-in-Training, Bible College. Members can always enrol and see their own progress.' },
    surveys: { label: 'Surveys & Polls', description: 'Create and send polls and surveys. Everyone can answer.' },
    sermons: { label: 'Sermon Library', description: 'Upload sermons and manage the podcast. Everyone can listen.' },
    devotionals: { label: 'Devotionals', description: 'Publish daily devotionals and reading plans. Everyone can read.' },
    prayer: { label: 'Prayer Wall (prayer team)', description: 'See team-only requests and moderate the wall. Everyone can post and pray.' },
    displays: { label: 'Service Screens', description: 'Foyer TV screens: slides, birthdays, giving totals, Wi-Fi' },
    spending: { label: 'Spending Requests', description: 'Department spending requests and budgets. "Approve" = approve a stage; "Edit" = record payment. Anyone can raise a request for their department.' },
    bookings: { label: 'Room & Equipment Booking', description: 'Manage rooms, equipment and approve bookings. Members can always request a booking.' },
};

const p = (spec: string): Permission => ({
    view: spec.includes('v'),
    create: spec.includes('c'),
    edit: spec.includes('e'),
    delete: spec.includes('d'),
    approve: spec.includes('a'),
    export: spec.includes('x'),
});

const NONE = p('');
const ALL = p('vcedax');

const build = (spec: Partial<Record<Module, string>>): PermissionMap => {
    const map = {} as PermissionMap;
    for (const m of MODULES) map[m] = spec[m] ? p(spec[m] as string) : { ...NONE };
    return map;
};

/** Roles that bypass module checks entirely. */
export const FULL_ACCESS_ROLES = ['super_admin', 'admin'];

export const ROLE_DEFAULTS: Record<string, PermissionMap> = {
    pastor: build({
        dashboard: 'v', members: 'vcedx', first_timers: 'vcedx', follow_up: 'vcedax', groups: 'vcedax',
        families: 'vcedx', events: 'vcedax', attendance: 'vcedx', service_reports: 'vcedax',
        celebrations: 'vcex', communication: 'vcex', wallet: 'vcx', financials: 'vax', reports: 'vx',
        approvals: 'va', audit_logs: 'vx', privacy: 'vcea', settings: 've', access_control: 'v',
        marketplace: 'vcea', fellowships: 'vcedax', testimonies: 'vcedax', website: 'vcea',
        kids_checkin: 'vcex', welfare: 'vcax', records: 'vcedx', care_alerts: 'vcedx', rotas: 'vcedx',
        structure: 'vcex', classes: 'vcedx', surveys: 'vcedx', sermons: 'vcedx', devotionals: 'vcedx',
        prayer: 'vcedx', displays: 'vced', spending: 'vax', bookings: 'vcea',
    }),
    finance: build({
        dashboard: 'v', members: 'v', financials: 'vcedx', wallet: 'v', reports: 'vx', approvals: 'v',
        events: 'v', welfare: 'vex', spending: 'vcaex', bookings: 'v', structure: 'v',
    }),
    staff: build({
        dashboard: 'v', members: 'vce', first_timers: 'vce', follow_up: 'vce', groups: 'v', families: 'vce',
        events: 'vce', attendance: 'vce', service_reports: 'vc', celebrations: 'v', communication: 'vc',
        wallet: 'v', reports: 'v', approvals: 'v',
        fellowships: 'vc', testimonies: 'v', website: 'vc', marketplace: 'v',
        kids_checkin: 'vce', records: 'v', care_alerts: 'v', rotas: 'vce', classes: 'vce', surveys: 'vc',
        sermons: 'vce', devotionals: 'vce', prayer: 'v', displays: 'v', bookings: 'v',
    }),
    follow_up_leader: build({
        dashboard: 'v', members: 'v', first_timers: 'vce', follow_up: 'vceda', communication: 'vc',
        celebrations: 'v', events: 'v', approvals: 'v', care_alerts: 'vce', prayer: 'v',
    }),
    follow_up_coordinator: build({
        dashboard: 'v', members: 'v', first_timers: 've', follow_up: 'vce', communication: 'vc', events: 'v',
    }),
    member: build({ dashboard: 'v', events: 'v' }),
};

export const fullAccessMap = (): PermissionMap => build(Object.fromEntries(MODULES.map((m) => [m, 'vcedax'])));
export const emptyMap = (): PermissionMap => build({});
export const roleDefaults = (role: string): PermissionMap =>
    FULL_ACCESS_ROLES.includes(role) ? fullAccessMap() : JSON.parse(JSON.stringify(ROLE_DEFAULTS[role] || ROLE_DEFAULTS.member));

/** Maps an API prefix to a module, plus paths that stay public/unguarded. */
export const ROUTE_MODULES: Array<{ prefix: string; module: Module; publicPatterns?: RegExp[]; ownPatterns?: RegExp[] }> = [
    { prefix: '/members', module: 'members' },
    { prefix: '/first-timers', module: 'first_timers' },
    { prefix: '/follow-up', module: 'follow_up', ownPatterns: [/^\/my-assignments/, /^\/activities/] },
    { prefix: '/groups', module: 'groups' },
    { prefix: '/families', module: 'families' },
    {
        prefix: '/events',
        module: 'events',
        publicPatterns: [/^\/checkin\//, /^\/registrations\/?$/, /^\/public\//],
        // Members can always tell the church they will be absent
        ownPatterns: [/^\/[0-9a-f-]{36}\/absence\/?$/i, /^\/meta\//],
    },
    { prefix: '/attendance', module: 'attendance', publicPatterns: [/^\/event\//, /^\/checkin\//] },
    // Manual registration / walk-in check-in is an ushering (attendance) function
    { prefix: '/registrations', module: 'attendance' },
    { prefix: '/service-reports', module: 'service_reports' },
    { prefix: '/celebrations', module: 'celebrations', ownPatterns: [/^\/automation\/preview/] },
    { prefix: '/sms', module: 'communication' },
    { prefix: '/email', module: 'communication', publicPatterns: [/^\/track\//, /^\/unsubscribe/] },
    { prefix: '/whatsapp', module: 'communication', publicPatterns: [/^\/webhook/] },
    { prefix: '/voice', module: 'communication' },
    { prefix: '/wallet', module: 'wallet' },
    { prefix: '/billing', module: 'wallet', publicPatterns: [/^\/webhook/, /^\/pricing\/public/] },
    { prefix: '/payments', module: 'wallet', publicPatterns: [/^\/webhook/, /^\/paystack\/public-key/] },
    { prefix: '/financials', module: 'financials' },
    { prefix: '/giving', module: 'financials', publicPatterns: [/^\/public\//] },
    { prefix: '/reports', module: 'reports', publicPatterns: [/^\/dashboard\/?$/] },
    // /analytics/attendance is checked against the attendance module in its route
    { prefix: '/analytics', module: 'reports', publicPatterns: [/^\/dashboard\/?$/, /^\/sidebar-counts\/?$/, /^\/week-highlights\/?$/, /^\/attendance\/?$/] },
    { prefix: '/audit-logs', module: 'audit_logs' },
    { prefix: '/privacy', module: 'privacy', publicPatterns: [/^\/public\//] },
    { prefix: '/integrations', module: 'settings' },
    { prefix: '/communication-schedules', module: 'communication' },
];

/** Translate an HTTP request into the action it needs. */
export const actionForRequest = (method: string, path: string): Action => {
    if (/\/export(\b|\/|$)/i.test(path)) return 'export';
    if (/\/(approve|reject)(\b|\/|$)/i.test(path)) return 'approve';
    switch (method.toUpperCase()) {
        case 'GET':
        case 'HEAD':
        case 'OPTIONS':
            return 'view';
        case 'POST':
            return 'create';
        case 'PUT':
        case 'PATCH':
            return 'edit';
        case 'DELETE':
            return 'delete';
        default:
            return 'view';
    }
};
