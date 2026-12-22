import { Component, Fragment, Suspense, type ErrorInfo, type ReactNode } from 'react';
import { tryRecoverFromChunkError } from './chunk-recovery';
import {
  isChunkLoadError,
  isLoopbackHostname,
  normalizeError,
  redactSensitiveText,
  type ErrorBoundaryVariant,
  type ErrorCategory
} from './diagnostics';
import { ErrorFallbackView } from './ErrorFallbackView';

export const ERROR_BOUNDARY_PROBE_EVENT = 'agentdock:test-error-boundary';

export interface ErrorBoundaryProps {
  variant?: ErrorBoundaryVariant;
  scope: string;
  resetKey?: string | number;
  title?: string;
  description?: string;
  rawFallbackText?: string;
  closeLabel?: string;
  modal?: boolean;
  onReset?: () => void;
  onClose?: () => void;
  onHome?: () => void;
  onError?: (error: Error, info: ErrorInfo) => void;
  children?: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
  category: ErrorCategory;
  componentStack: string;
  probeError: Error | null;
  resetNonce: number;
}

function ProbeThrower({ error }: { error: Error | null }): null {
  if (error) throw error;
  return null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = {
    error: null,
    category: 'render-error',
    componentStack: '',
    probeError: null,
    resetNonce: 0
  };

  private handleProbeEvent = (event: Event) => {
    if (!isLoopbackHostname()) return;
    const detail = (event as CustomEvent<{ scope?: string; message?: string; chunk?: boolean }>).detail;
    if (!detail || detail.scope !== this.props.scope) return;
    const message = detail.message || `Simulated ${this.props.scope} render failure`;
    const err = new Error(message);
    if (detail.chunk) err.name = 'ChunkLoadError';
    this.setState({ probeError: err });
  };

  static getDerivedStateFromError(rawError: unknown): Partial<ErrorBoundaryState> {
    const error = normalizeError(rawError);
    return {
      error,
      category: isChunkLoadError(error) ? 'chunk-mismatch' : 'render-error',
      probeError: null
    };
  }

  componentDidMount() {
    if (typeof window !== 'undefined' && isLoopbackHostname()) {
      window.addEventListener(ERROR_BOUNDARY_PROBE_EVENT, this.handleProbeEvent);
    }
  }

  componentWillUnmount() {
    if (typeof window !== 'undefined') {
      window.removeEventListener(ERROR_BOUNDARY_PROBE_EVENT, this.handleProbeEvent);
    }
  }

  componentDidCatch(rawError: Error, info: ErrorInfo) {
    const error = normalizeError(rawError);
    const componentStack = info.componentStack ?? '';
    this.setState({ componentStack });
    this.props.onError?.(error, info);

    if (typeof console !== 'undefined' && typeof console.error === 'function') {
      console.error(
        `[AgentDock ErrorBoundary:${this.props.scope}]`,
        redactSensitiveText(error.message || error.name)
      );
    }

    if (isChunkLoadError(error)) {
      tryRecoverFromChunkError({ error });
    }
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps) {
    if (prevProps.resetKey !== this.props.resetKey && (this.state.error || this.state.probeError)) {
      this.setState(prev => ({
        error: null,
        category: 'render-error',
        componentStack: '',
        probeError: null,
        resetNonce: prev.resetNonce + 1
      }));
    }
  }

  private handleRetry = () => {
    this.setState(prev => ({
      error: null,
      category: 'render-error',
      componentStack: '',
      probeError: null,
      resetNonce: prev.resetNonce + 1
    }));
    this.props.onReset?.();
  };

  render() {
    if (this.state.error) {
      return (
        <ErrorFallbackView
          error={this.state.error}
          variant={this.props.variant ?? 'section'}
          scope={this.props.scope}
          category={this.state.category}
          componentStack={this.state.componentStack}
          title={this.props.title}
          description={this.props.description}
          rawFallbackText={this.props.rawFallbackText}
          closeLabel={this.props.closeLabel}
          modal={this.props.modal}
          onRetry={this.handleRetry}
          onClose={this.props.onClose}
          onHome={this.props.onHome}
        />
      );
    }

    return (
      <Fragment key={this.state.resetNonce}>
        {this.state.probeError ? <ProbeThrower error={this.state.probeError}/> : null}
        {this.props.children}
      </Fragment>
    );
  }
}

export function AppErrorBoundary({
  children,
  onReset,
  onHome,
  onError
}: {
  children: ReactNode;
  onReset?: () => void;
  onHome?: () => void;
  onError?: (error: Error, info: ErrorInfo) => void;
}) {
  return (
    <ErrorBoundary
      variant="root"
      scope="root"
      onReset={onReset}
      onHome={onHome}
      onError={onError}
    >
      {children}
    </ErrorBoundary>
  );
}

export function SectionErrorBoundary(props: Omit<ErrorBoundaryProps, 'variant'>) {
  return <ErrorBoundary {...props} variant="section"/>;
}

export function InlineErrorBoundary(props: Omit<ErrorBoundaryProps, 'variant'>) {
  return <ErrorBoundary {...props} variant="inline"/>;
}

export function LazyBoundary({
  scope,
  variant = 'section',
  fallback = null,
  resetKey,
  title,
  closeLabel,
  modal,
  onClose,
  children
}: {
  scope: string;
  variant?: ErrorBoundaryVariant;
  fallback?: ReactNode;
  resetKey?: string | number;
  title?: string;
  closeLabel?: string;
  modal?: boolean;
  onClose?: () => void;
  children: ReactNode;
}) {
  return (
    <ErrorBoundary
      variant={variant}
      scope={scope}
      resetKey={resetKey}
      title={title}
      closeLabel={closeLabel}
      modal={modal}
      onClose={onClose}
    >
      <Suspense fallback={fallback}>{children}</Suspense>
    </ErrorBoundary>
  );
}
