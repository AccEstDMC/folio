import type { KeyboardEvent } from 'react';
import { FileOutput, FileText, Images, Lock, type LucideIcon } from 'lucide-react';
import type { ModuleId } from '../types/app';

export interface NavbarProps {
  activeModule: ModuleId;
  onSelectModule: (moduleId: ModuleId) => void;
}

interface NavTabItem {
  id: ModuleId;
  label: string;
  icon: LucideIcon;
}

const NAV_TABS: readonly NavTabItem[] = [
  { id: 'images-to-pdf', label: 'Imágenes a PDF', icon: Images },
  { id: 'word-to-pdf', label: 'Word a PDF', icon: FileText },
  { id: 'pdf-to-word', label: 'PDF a Word', icon: FileOutput },
] as const;

export function Navbar({ activeModule, onSelectModule }: NavbarProps) {
  const handleTabKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    let nextIndex: number | null = null;

    if (event.key === 'ArrowRight') {
      nextIndex = (index + 1) % NAV_TABS.length;
    } else if (event.key === 'ArrowLeft') {
      nextIndex = (index - 1 + NAV_TABS.length) % NAV_TABS.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = NAV_TABS.length - 1;
    }

    if (nextIndex !== null) {
      event.preventDefault();
      const targetTab = NAV_TABS[nextIndex];
      onSelectModule(targetTab.id);
      const button = event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(
        `[data-tab-id="${targetTab.id}"]`,
      );
      button?.focus();
    }
  };

  return (
    <header
      data-folio-chrome="true"
      className="safe-top sticky top-0 z-30 border-b border-white/[0.08] bg-[#0A0B0E]/90 backdrop-blur-md"
    >
      <div className="safe-x mx-auto max-w-5xl px-3 sm:px-6">
        {/* Top Row: Brand Identity + Desktop Segmented Tabs */}
        <div className="flex h-13 items-center justify-between gap-3 md:h-16">
          {/* Brand Mark + Wordmark + Privacy Pill */}
          <div className="flex min-w-0 items-center gap-2.5">
            <div
              aria-hidden="true"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[9px] border border-white/[0.10] bg-[#13151B]"
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                className="h-4.5 w-4.5"
                xmlns="http://www.w3.org/2000/svg"
              >
                <path
                  d="M6.5 4.75A1.25 1.25 0 0 1 7.75 3.5h5.879c.331 0 .649.132.884.366l3.121 3.121c.234.235.366.553.366.884V19.25a1.25 1.25 0 0 1-1.25 1.25h-9A1.25 1.25 0 0 1 6.5 19.25V4.75Z"
                  fill="#1A1D26"
                  stroke="#6366F1"
                  strokeWidth="1.6"
                />
                <path
                  d="M13.75 3.5V7a1 1 0 0 0 1 1h3.25"
                  stroke="#818CF8"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                />
                <path
                  d="M9.5 12.75h5M9.5 16h3.5"
                  stroke="#F3F4F6"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                />
              </svg>
            </div>

            <span
              className="text-[17px] font-bold tracking-[-0.02em] text-[#F3F4F6]"
              style={{ fontFamily: 'var(--font-display)' }}
            >
              Folio
            </span>

            <span
              title="Tus archivos se procesan exclusivamente en este dispositivo"
              className="inline-flex shrink-0 items-center gap-1 rounded-full border border-white/[0.08] bg-[#13151B] px-2.5 py-0.5 text-xs font-medium text-[#B0B8C9]"
            >
              <Lock className="h-3 w-3 text-[#818CF8]" aria-hidden="true" />
              <span>Local</span>
            </span>
          </div>

          {/* Desktop 3-Tab Switcher */}
          <nav
            aria-label="Módulos de Folio"
            className="hidden md:block"
          >
            <div
              role="tablist"
              aria-label="Herramientas PDF y Word"
              className="inline-flex items-center gap-1 rounded-[12px] border border-white/[0.08] bg-[#13151B] p-1"
            >
              {NAV_TABS.map((tab, index) => {
                const Icon = tab.icon;
                const isActive = activeModule === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    id={`tab-desktop-${tab.id}`}
                    data-tab-id={tab.id}
                    aria-selected={isActive}
                    aria-controls={`panel-${tab.id}`}
                    tabIndex={isActive ? 0 : -1}
                    onClick={() => onSelectModule(tab.id)}
                    onKeyDown={(e) => handleTabKeyDown(e, index)}
                    className={`folio-pressable inline-flex min-h-[40px] items-center gap-2 rounded-[9px] px-4 text-[14.5px] font-semibold ${
                      isActive
                        ? 'border border-[#6366F1]/35 bg-[#1A1D26] text-[#F3F4F6] shadow-[0_1px_2px_rgba(10,11,14,0.35)]'
                        : 'border border-transparent text-[#B0B8C9] hover:bg-[#1A1D26]/60 hover:text-[#F3F4F6]'
                    }`}
                  >
                    <Icon
                      className={`h-4 w-4 shrink-0 ${
                        isActive ? 'text-[#818CF8]' : 'text-[#7E879B]'
                      }`}
                      aria-hidden="true"
                    />
                    <span className="whitespace-nowrap">{tab.label}</span>
                  </button>
                );
              })}
            </div>
          </nav>
        </div>

        {/* Mobile Full-Width 3-Tab Segmented Switcher (>= 44px touch height, zero overflow) */}
        <nav
          aria-label="Módulos de Folio"
          className="pb-2.5 md:hidden"
        >
          <div
            role="tablist"
            aria-label="Herramientas PDF y Word"
            className="grid grid-cols-3 gap-1 rounded-[12px] border border-white/[0.08] bg-[#13151B] p-1"
          >
            {NAV_TABS.map((tab, index) => {
              const Icon = tab.icon;
              const isActive = activeModule === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  id={`tab-mobile-${tab.id}`}
                  data-tab-id={tab.id}
                  aria-selected={isActive}
                  aria-controls={`panel-${tab.id}`}
                  tabIndex={isActive ? 0 : -1}
                  onClick={() => onSelectModule(tab.id)}
                  onKeyDown={(e) => handleTabKeyDown(e, index)}
                  className={`folio-pressable flex min-h-[46px] min-w-0 flex-col items-center justify-center gap-1 rounded-[9px] px-1.5 py-1.5 text-center ${
                    isActive
                      ? 'border border-[#6366F1]/35 bg-[#1A1D26] text-[#F3F4F6] shadow-[0_1px_2px_rgba(10,11,14,0.35)]'
                      : 'border border-transparent text-[#B0B8C9]'
                  }`}
                >
                  <Icon
                    className={`h-4 w-4 shrink-0 ${
                      isActive ? 'text-[#818CF8]' : 'text-[#7E879B]'
                    }`}
                    aria-hidden="true"
                  />
                  <span className="max-w-full truncate text-[12px] font-semibold leading-tight">
                    {tab.label}
                  </span>
                </button>
              );
            })}
          </div>
        </nav>
      </div>
    </header>
  );
}
