import type { SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement>;

function BaseIcon({ className = "size-4", children, ...props }: IconProps) {
    return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className} {...props}>
            {children}
        </svg>
    );
}

export function LogoMark({ className = "size-7" }: { className?: string }) {
    return (
        <svg viewBox="0 0 100 100" fill="none" aria-hidden="true" className={className}>
            <g className="text-[#40403e] dark:text-zinc-100">
                <path d="M 9 55 V 25 A 16 16 0 0 1 25 9 H 75 A 16 16 0 0 1 91 25 V 30.5" stroke="currentColor" strokeWidth="8" strokeLinecap="butt" />
                <path d="M 9 72 V 75 A 16 16 0 0 0 25 91 H 48" stroke="currentColor" strokeWidth="8" strokeLinecap="butt" />
                <rect x="22" y="23.5" width="43" height="8.5" rx="4.25" fill="currentColor" />
                <path d="M 60.5 31.5 C 52 33 47.5 39 47.5 48 V 56 H 39.5 V 47 C 39.5 36.5 46 31.5 58 31.5 Z" fill="currentColor" />
            </g>
            <g className="text-[#234056] dark:text-blue-400">
                <path d="M 9 54 A 17.25 17.25 0 0 0 43.5 55" stroke="currentColor" strokeWidth="8" strokeLinecap="butt" />
                <path d="M 48 91 H 75 A 16 16 0 0 0 91 75 V 55" stroke="currentColor" strokeWidth="8" strokeLinecap="butt" />
                <path d="M 80.5 31.2 A 23 23 0 0 1 91 52 V 56" stroke="currentColor" strokeWidth="7.8" strokeLinecap="butt" />
                <path d="M 69.8 34.2 V 28 A 4.5 4.5 0 1 1 78.8 28 A 4.5 4.5 0 0 1 74.3 32.5 C 72.4 32.5 70.9 33.2 69.8 34.2 Z" fill="currentColor" />
                <rect x="69.8" y="35.2" width="8.2" height="41.3" rx="4.1" fill="currentColor" />
                <path d="M 71 49.5 H 58 C 51.2 49.5 47.5 53.5 47.5 60.5 V 63.5 C 49.2 59.2 53 57.5 58.5 57.5 H 71 Z" fill="currentColor" />
            </g>
        </svg>
    );
}

export function DashboardIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <rect x="3" y="3" width="7" height="9" rx="1.5" />
            <rect x="14" y="3" width="7" height="5" rx="1.5" />
            <rect x="14" y="12" width="7" height="9" rx="1.5" />
            <rect x="3" y="16" width="7" height="5" rx="1.5" />
        </BaseIcon>
    );
}

export function PlugIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <path d="M12 22v-5" />
            <path d="M9 8V2" />
            <path d="M15 8V2" />
            <path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z" />
        </BaseIcon>
    );
}

export function UsersIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
            <circle cx="9" cy="7" r="4" />
            <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
            <path d="M16 3.13a4 4 0 0 1 0 7.75" />
        </BaseIcon>
    );
}

export function ActivityIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <path d="M22 12h-4l-3 9L9 3l-3 9H2" />
        </BaseIcon>
    );
}

export function SunIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <circle cx="12" cy="12" r="4" />
            <path d="M12 2v2" />
            <path d="M12 20v2" />
            <path d="m4.93 4.93 1.41 1.41" />
            <path d="m17.66 17.66 1.41 1.41" />
            <path d="M2 12h2" />
            <path d="M20 12h2" />
            <path d="m6.34 17.66-1.41 1.41" />
            <path d="m19.07 4.93-1.41 1.41" />
        </BaseIcon>
    );
}

export function MoonIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
        </BaseIcon>
    );
}

export function RefreshIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
            <path d="M21 3v5h-5" />
            <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
            <path d="M8 16H3v5" />
        </BaseIcon>
    );
}

export function ExternalLinkIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <path d="M15 3h6v6" />
            <path d="M10 14 21 3" />
            <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
        </BaseIcon>
    );
}

export function LogoutIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
            <polyline points="16 17 21 12 16 7" />
            <line x1="21" x2="9" y1="12" y2="12" />
        </BaseIcon>
    );
}

export function PlusIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <path d="M5 12h14" />
            <path d="M12 5v14" />
        </BaseIcon>
    );
}

export function TrashIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <path d="M3 6h18" />
            <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
            <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
        </BaseIcon>
    );
}

export function EditIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <path d="M12 20h9" />
            <path d="M16.376 3.622a1 1 0 0 1 3.002 3.002L7.368 18.635a2 2 0 0 1-.855.506l-2.872.838a.5.5 0 0 1-.62-.62l.838-2.872a2 2 0 0 1 .506-.854z" />
        </BaseIcon>
    );
}

export function XIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <path d="M18 6 6 18" />
            <path d="m6 6 12 12" />
        </BaseIcon>
    );
}

export function EyeIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" />
            <circle cx="12" cy="12" r="3" />
        </BaseIcon>
    );
}

export function EyeOffIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49" />
            <path d="M14.084 14.158a3 3 0 0 1-4.242-4.242" />
            <path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143" />
            <path d="m2 2 20 20" />
        </BaseIcon>
    );
}

export function SearchIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <circle cx="11" cy="11" r="8" />
            <path d="m21 21-4.3-4.3" />
        </BaseIcon>
    );
}

export function MenuIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <line x1="4" x2="20" y1="12" y2="12" />
            <line x1="4" x2="20" y1="6" y2="6" />
            <line x1="4" x2="20" y1="18" y2="18" />
        </BaseIcon>
    );
}

export function ZapIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z" />
        </BaseIcon>
    );
}

export function ServerIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <rect width="20" height="8" x="2" y="2" rx="2" ry="2" />
            <rect width="20" height="8" x="2" y="14" rx="2" ry="2" />
            <line x1="6" x2="6.01" y1="6" y2="6" />
            <line x1="6" x2="6.01" y1="18" y2="18" />
        </BaseIcon>
    );
}

export function CheckCircleIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <circle cx="12" cy="12" r="10" />
            <path d="m9 12 2 2 4-4" />
        </BaseIcon>
    );
}

export function AlertCircleIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <circle cx="12" cy="12" r="10" />
            <line x1="12" x2="12" y1="8" y2="12" />
            <line x1="12" x2="12.01" y1="16" y2="16" />
        </BaseIcon>
    );
}

export function ChevronLeftIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <path d="m15 18-6-6 6-6" />
        </BaseIcon>
    );
}

export function ChevronRightIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <path d="m9 18 6-6-6-6" />
        </BaseIcon>
    );
}

export function CodeIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <polyline points="16 18 22 12 16 6" />
            <polyline points="8 6 2 12 8 18" />
            <line x1="14" x2="10" y1="4" y2="20" />
        </BaseIcon>
    );
}

export function CalendarIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <rect width="18" height="18" x="3" y="4" rx="2" />
            <line x1="16" x2="16" y1="2" y2="6" />
            <line x1="8" x2="8" y1="2" y2="6" />
            <line x1="3" x2="21" y1="10" y2="10" />
        </BaseIcon>
    );
}

export function ImageIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
            <circle cx="9" cy="9" r="2" />
            <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
        </BaseIcon>
    );
}

export function AlertTriangleIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
            <path d="M12 9v4" />
            <path d="M12 17h.01" />
        </BaseIcon>
    );
}

export function ClockIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <circle cx="12" cy="12" r="10" />
            <polyline points="12 6 12 12 16 14" />
        </BaseIcon>
    );
}

export function ShieldCheckIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
            <path d="m9 12 2 2 4-4" />
        </BaseIcon>
    );
}

export function LayersIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z" />
            <path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65" />
            <path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65" />
        </BaseIcon>
    );
}

export function CpuIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <rect width="16" height="16" x="4" y="4" rx="2" />
            <rect width="6" height="6" x="9" y="9" rx="1" />
            <path d="M15 2v2" />
            <path d="M15 20v2" />
            <path d="M2 15h2" />
            <path d="M2 9h2" />
            <path d="M20 15h2" />
            <path d="M20 9h2" />
            <path d="M9 2v2" />
            <path d="M9 20v2" />
        </BaseIcon>
    );
}

export function TagIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <circle cx="12" cy="18" r="3" />
            <circle cx="6" cy="6" r="3" />
            <path d="M6 21V9a9 9 0 0 0 9 9" />
        </BaseIcon>
    );
}

export function ChevronDownIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <path d="m6 9 6 6 6-6" />
        </BaseIcon>
    );
}

export function CheckIcon(props: IconProps) {
    return (
        <BaseIcon {...props}>
            <path d="M20 6 9 17l-5-5" />
        </BaseIcon>
    );
}
