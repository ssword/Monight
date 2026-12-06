import noUiSlider, { type API } from 'nouislider';
import { debugLog } from '../lib/debug-log';
import { DEFAULT_APPEARANCE_PRESET, type FilterSettings, PRESETS } from './filters';

/**
 * Manages the dark mode customization sliders
 */
export class SliderManager {
  private sliders: Map<keyof FilterSettings, API> = new Map();
  private onUpdate: (settings: FilterSettings) => void;
  private initialized = false;
  private updateTimeout: number | null = null;
  // The active Document's settings, so the sliders open where the page is.
  private target: FilterSettings = { ...PRESETS[DEFAULT_APPEARANCE_PRESET] };

  constructor(onUpdate: (settings: FilterSettings) => void) {
    this.onUpdate = onUpdate;
  }

  /**
   * Initialize all sliders
   */
  initialize(): void {
    if (this.initialized) return;
    const start = this.target;

    // Create each slider with appropriate ranges
    this.createSlider('brightness', start.brightness, 0, 100, 1);
    this.createSlider('grayscale', start.grayscale, 0, 100, 1);
    this.createSlider('invert', start.invert, 0, 100, 1);
    this.createSlider('sepia', start.sepia, 0, 100, 1);
    this.createSlider('hue', start.hue, 0, 360, 1);
    this.createSlider('extraBrightness', start.extraBrightness, -100, 200, 1);

    this.initialized = true;
    debugLog('SliderManager initialized');
  }

  /**
   * Create a single slider
   */
  private createSlider(
    name: keyof FilterSettings,
    start: number,
    min: number,
    max: number,
    step: number,
  ): void {
    const elementId = `${name}Slider`;
    const element = document.getElementById(elementId);

    if (!element) {
      console.error(`Slider element not found: ${elementId}`);
      return;
    }

    // Create slider
    const slider = noUiSlider.create(element, {
      start,
      step,
      connect: 'lower',
      range: { min, max },
      tooltips: {
        to: (value: number) => {
          // Format tooltip based on slider type
          if (name === 'hue') {
            return `${Math.round(value)}°`;
          }
          return `${Math.round(value)}%`;
        },
        from: (value: string) => Number(value.replace(/[°%]/g, '')),
      },
    });

    // Store slider instance
    this.sliders.set(name, slider);

    // Add update listener with debouncing
    slider.on('update', () => this.handleUpdate());

    debugLog(`Created slider: ${name} (${min}-${max}, start: ${start})`);
  }

  /**
   * Handle slider updates with debouncing for smooth performance
   */
  private handleUpdate(): void {
    // Clear existing timeout
    if (this.updateTimeout !== null) {
      clearTimeout(this.updateTimeout);
    }

    // Debounce updates to ~60fps (16ms)
    this.updateTimeout = window.setTimeout(() => {
      const settings = this.getCurrentSettings();
      this.onUpdate(settings);
      this.updateTimeout = null;
    }, 16);
  }

  /**
   * Get current filter settings from all sliders
   */
  getCurrentSettings(): FilterSettings {
    return {
      brightness: this.getValue('brightness'),
      grayscale: this.getValue('grayscale'),
      invert: this.getValue('invert'),
      sepia: this.getValue('sepia'),
      hue: this.getValue('hue'),
      extraBrightness: this.getValue('extraBrightness'),
    };
  }

  /**
   * Get value from a specific slider
   */
  private getValue(name: keyof FilterSettings): number {
    const slider = this.sliders.get(name);
    if (!slider) return 0;

    const value = slider.get();
    if (typeof value === 'string') {
      return Number(value);
    } else if (Array.isArray(value)) {
      return Number(value[0]);
    }
    return Number(value);
  }

  /**
   * Update all sliders to match a preset
   */
  setPreset(settings: FilterSettings): void {
    this.target = { ...settings };
    if (!this.initialized) return;

    // Update each slider without triggering updates
    this.sliders.get('brightness')?.set(settings.brightness);
    this.sliders.get('grayscale')?.set(settings.grayscale);
    this.sliders.get('invert')?.set(settings.invert);
    this.sliders.get('sepia')?.set(settings.sepia);
    this.sliders.get('hue')?.set(settings.hue);
    this.sliders.get('extraBrightness')?.set(settings.extraBrightness);

    debugLog('Updated sliders to preset:', settings);
  }

  /**
   * Check if sliders are initialized
   */
  isInitialized(): boolean {
    return this.initialized;
  }

  /**
   * Destroy all sliders and cleanup
   */
  destroy(): void {
    if (this.updateTimeout !== null) {
      clearTimeout(this.updateTimeout);
    }

    this.sliders.forEach((slider, name) => {
      try {
        slider.destroy();
        debugLog(`Destroyed slider: ${name}`);
      } catch (error) {
        console.error(`Error destroying slider ${name}:`, error);
      }
    });

    this.sliders.clear();
    this.initialized = false;
  }
}
