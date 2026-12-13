import { useCallback, useRef, useState } from 'react';
import { useGSAP } from '@gsap/react';
import gsap from 'gsap';
import { Toaster } from 'sonner';
import { ImagesToPdfModule } from './components/ImagesToPdfModule';
import { Navbar } from './components/Navbar';
import { PdfPreviewModal } from './components/PdfPreviewModal';
import { PdfToWordModule } from './components/PdfToWordModule';
import { WordToPdfModule } from './components/WordToPdfModule';
import type { GeneratedPdfDocument, ModuleId } from './types/app';

gsap.registerPlugin(useGSAP);

export default function App() {
  const [activeModule, setActiveModule] = useState<ModuleId>('images-to-pdf');
  const [visitedModules, setVisitedModules] = useState<Record<ModuleId, boolean>>({
    'images-to-pdf': true,
    'word-to-pdf': false,
    'pdf-to-word': false,
  });
  const [previewDoc, setPreviewDoc] = useState<GeneratedPdfDocument | null>(null);

  const mainScopeRef = useRef<HTMLElement>(null);
  const panelRefs = useRef<Record<ModuleId, HTMLElement | null>>({
    'images-to-pdf': null,
    'word-to-pdf': null,
    'pdf-to-word': null,
  });
  const hasMountedOnceRef = useRef(false);

  const handleSelectModule = useCallback((nextModule: ModuleId) => {
    setActiveModule(nextModule);
    setVisitedModules((prev) =>
      prev[nextModule] ? prev : { ...prev, [nextModule]: true },
    );

    if (window.scrollY > 80) {
      window.scrollTo({ top: 0, behavior: 'auto' });
    }
  }, []);

  const handleOpenPreview = useCallback((doc: GeneratedPdfDocument) => {
    setPreviewDoc(doc);
  }, []);

  const handleClosePreview = useCallback(() => {
    setPreviewDoc(null);
  }, []);

  useGSAP(
    () => {
      const activePanel = panelRefs.current[activeModule];
      if (!activePanel) return;

      // Keep initial paint instant; animate subtle entrance on subsequent module switches
      if (!hasMountedOnceRef.current) {
        hasMountedOnceRef.current = true;
        return;
      }

      const reduced =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;

      if (reduced) {
        gsap.fromTo(
          activePanel,
          { opacity: 0 },
          {
            opacity: 1,
            duration: 0.14,
            ease: 'power1.out',
            clearProps: 'opacity',
          },
        );
        return;
      }

      // Clear transform after settling so fixed mobile action bars inside modules remain viewport-anchored
      gsap.fromTo(
        activePanel,
        { opacity: 0, y: 6 },
        {
          opacity: 1,
          y: 0,
          duration: 0.2,
          ease: 'power2.out',
          clearProps: 'transform,opacity',
        },
      );
    },
    { scope: mainScopeRef, dependencies: [activeModule] },
  );

  return (
    <div className="flex min-h-dvh flex-col bg-[#0A0B0E] text-[#F3F4F6]">
      <Navbar
        activeModule={activeModule}
        onSelectModule={handleSelectModule}
      />

      <main
        ref={mainScopeRef}
        className="safe-x mx-auto flex w-full max-w-5xl flex-1 flex-col px-3 pt-4 pb-8 sm:px-6 sm:pt-5 sm:pb-10"
      >
        {/* Module 1: Images to PDF (always mounted once visited to preserve loaded photos) */}
        {visitedModules['images-to-pdf'] ? (
          <section
            ref={(el) => {
              panelRefs.current['images-to-pdf'] = el;
            }}
            id="panel-images-to-pdf"
            role="tabpanel"
            aria-labelledby="tab-desktop-images-to-pdf"
            hidden={activeModule !== 'images-to-pdf'}
            className={activeModule === 'images-to-pdf' ? 'block flex-1' : 'hidden'}
          >
            <ImagesToPdfModule onOpenPreview={handleOpenPreview} />
          </section>
        ) : null}

        {/* Module 2: Word to PDF */}
        {visitedModules['word-to-pdf'] ? (
          <section
            ref={(el) => {
              panelRefs.current['word-to-pdf'] = el;
            }}
            id="panel-word-to-pdf"
            role="tabpanel"
            aria-labelledby="tab-desktop-word-to-pdf"
            hidden={activeModule !== 'word-to-pdf'}
            className={activeModule === 'word-to-pdf' ? 'block flex-1' : 'hidden'}
          >
            <WordToPdfModule onOpenPreview={handleOpenPreview} />
          </section>
        ) : null}

        {/* Module 3: PDF to Word */}
        {visitedModules['pdf-to-word'] ? (
          <section
            ref={(el) => {
              panelRefs.current['pdf-to-word'] = el;
            }}
            id="panel-pdf-to-word"
            role="tabpanel"
            aria-labelledby="tab-desktop-pdf-to-word"
            hidden={activeModule !== 'pdf-to-word'}
            className={activeModule === 'pdf-to-word' ? 'block flex-1' : 'hidden'}
          >
            <PdfToWordModule />
          </section>
        ) : null}
      </main>

      <footer
        data-folio-chrome="true"
        className="hidden border-t border-white/[0.06] py-3.5 md:block"
      >
        <div className="mx-auto flex max-w-5xl items-center justify-center px-6 text-[13px] font-medium text-[#7E879B]">
          <span>Folio · Tus archivos se procesan 100% en tu dispositivo</span>
        </div>
      </footer>

      <PdfPreviewModal
        document={previewDoc}
        onClose={handleClosePreview}
      />

      <Toaster
        theme="dark"
        position="top-center"
        offset={16}
        mobileOffset={12}
        toastOptions={{
          style: {
            background: '#13151B',
            border: '1px solid rgba(255, 255, 255, 0.10)',
            color: '#F3F4F6',
            boxShadow: '0 14px 36px rgba(10, 11, 14, 0.55)',
          },
        }}
      />
    </div>
  );
}
