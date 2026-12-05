/**
 * Registers every built-in recovery source (NFR-05, D-28): pages first, then diagrams. Import this (for its side
 * effect) wherever the combined recovery items are read: the dialog, the prompt, the status bar.
 */
import './pageItems';
import './diagramItems';
