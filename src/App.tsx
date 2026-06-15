import React, { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { Shield, Swords, Camera, Eye, Zap, RefreshCw, Layers, CheckCircle, Play, HelpCircle, X, Volume2, VolumeX, Pause } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';

// Definitions for local app structures
enum GameState {
  MENU,
  CONTROLS,
  ARENA
}

enum AttackState {
  IDLE,
  CHARGING,
  STRIKING,
  COOLDOWN
}

// Global shared AudioContext to completely eliminate garbage collection visual lags
let globalAudioCtx: AudioContext | null = null;

export default function App() {
  const [gameState, setGameState] = useState<GameState>(GameState.MENU);
  const gameStateRef = useRef<GameState>(GameState.MENU);
  const [isPaused, setIsPaused] = useState<boolean>(false);
  const isPausedRef = useRef<boolean>(false);

  const changeGameState = (state: GameState) => {
    gameStateRef.current = state;
    setGameState(state);
    if (state !== GameState.ARENA) {
      isPausedRef.current = false;
      setIsPaused(false);
    }
  };

  const [slowMo, setSlowMo] = useState<boolean>(false);
  const [projectileSpeed, setProjectileSpeed] = useState<number>(1.0);
  const [showControlsModal, setShowControlsModal] = useState<boolean>(false);
  const [lastParryResult, setLastParryResult] = useState<'NONE' | 'SUCCESS' | 'FAILED'>('NONE');
  const [parryTimerActive, setParryTimerActive] = useState<boolean>(false);
  const [stats, setStats] = useState({ successfulParries: 0, failedBlocks: 0, totalAttacks: 0 });
  const [soundEnabled, setSoundEnabled] = useState<boolean>(true);
  const [mobileControlsEnabled, setMobileControlsEnabled] = useState<boolean>(false);
  const [joystickKnob, setJoystickKnob] = useState<{ x: number; y: number }>({ x: 0, y: 0 });

  const handleJoystickTouch = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length === 0) return;
    const touch = e.touches[0];
    const rect = e.currentTarget.getBoundingClientRect();
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    
    // Vector from center
    let dx = touch.clientX - centerX;
    let dy = touch.clientY - centerY;
    
    const maxRadius = rect.width / 2;
    const distance = Math.hypot(dx, dy);
    
    if (distance > maxRadius) {
      dx = (dx / distance) * maxRadius;
      dy = (dy / distance) * maxRadius;
    }
    
    setJoystickKnob({ x: dx, y: dy });
    
    // Normalize movement values to -1.0 .. 1.0
    const normalizedX = dx / maxRadius;
    const normalizedY = -dy / maxRadius; // invert Y for standard game coordinates (up is positive)
    
    if (engineRef.current) {
      engineRef.current.touchJoystickDir = { x: normalizedX, y: normalizedY };
    }
  };

  const resetJoystickTouch = () => {
    setJoystickKnob({ x: 0, y: 0 });
    if (engineRef.current) {
      engineRef.current.touchJoystickDir = { x: 0, y: 0 };
    }
  };

  const [isPointerLocked, setIsPointerLocked] = useState<boolean>(false);
  const [playerHealth, setPlayerHealth] = useState<number>(100);
  const [bossHealth, setBossHealth] = useState<number>(100);

  const togglePause = () => {
    if (gameStateRef.current !== GameState.ARENA) return;
    const nextPaused = !isPausedRef.current;
    isPausedRef.current = nextPaused;
    setIsPaused(nextPaused);
    try {
      if (globalAudioCtx) {
        if (globalAudioCtx.state === 'suspended') {
          globalAudioCtx.resume();
        }
      }
      playSynthesizedSound('parry_trigger');
    } catch {}
  };

  const enterCombat = () => {
    setPlayerHealth(100);
    setBossHealth(100);
    setStats({ successfulParries: 0, failedBlocks: 0, totalAttacks: 0 });
    isPausedRef.current = false;
    setIsPaused(false);
    changeGameState(GameState.ARENA);
    setLastParryResult('NONE');
  };

  // References for WebGL canvas and game state
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const requestPointerLock = () => {
    if (canvasRef.current && document.pointerLockElement !== canvasRef.current) {
      canvasRef.current.requestPointerLock();
    }
  };

  // Core 3D engine refs (to avoid stale React closure values in the anim loop)
  const engineRef = useRef<{
    scene: THREE.Scene;
    camera: THREE.PerspectiveCamera;
    renderer: THREE.WebGLRenderer;
    zefiro: THREE.Group;
    enemy: THREE.Group;
    shield: THREE.Mesh;
    sword: THREE.Group;
    pawnBody: THREE.Mesh;
    crackedTexture: THREE.DataTexture;
    normalTexture: THREE.DataTexture;
    projectiles: THREE.Group[];
    particles: Array<{
      mesh: THREE.Mesh | THREE.Points;
      velocity: THREE.Vector3;
      life: number;
      maxLife: number;
      type: 'spark' | 'dust' | 'ring';
    }>;
    timeScale: number;
    camOrbit: {
      yaw: number;
      pitch: number;
      zoom: number;
      targetYaw: number;
      targetPitch: number;
      targetZoom: number;
      shakeIntensity: number;
      shakeDecay: number;
      shakeVector: THREE.Vector3;
    };
    keysPressed: { [key: string]: boolean };
    touchJoystickDir?: { x: number; y: number };
    triggerJump?: () => void;
    triggerDashRoll?: () => void;
    triggerSlashAttack?: () => void;
    triggerParry?: () => void;
    isDragging: boolean;
    prevMousePos: { x: number; y: number };
    attackState: AttackState;
    attackTimer: number;
    parryActive: boolean;
    parryWindowRemaining: number;
    hitStopFrames: number;
    knockback: number;
    playerHealth: number;
    bossHealth: number;
    enemies: Array<{
      group: THREE.Group;
      health: number;
      maxHealth: number;
      state: 'roam' | 'attack_charge' | 'attack_swing' | 'attack_cooldown';
      timer: number;
      roamTarget: THREE.Vector3;
      speed: number;
      damageCooldown: number;
      hasHitThisSwing?: boolean;
    }>;
  } | null>(null);

  // Audio synthesizers for divine effects (using Web Audio API to run offline without assets)
  const playSynthesizedSound = (type: 'parry_success' | 'parry_fail' | 'attack_charge' | 'attack_fire' | 'parry_trigger' | 'swing' | 'strike_success' | 'step_rock' | 'jump' | 'roll' | 'clash_metal') => {
    if (!soundEnabled) return;
    try {
      if (!globalAudioCtx) {
        const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
        if (AudioCtx) {
          globalAudioCtx = new AudioCtx();
        }
      }
      if (!globalAudioCtx) return;
      const ctx = globalAudioCtx;
      if (ctx.state === 'suspended') {
        ctx.resume();
      }

      // Safe master node to prevent speaker blowouts
      const masterVolume = ctx.createGain();
      masterVolume.gain.setValueAtTime(0.24, ctx.currentTime);
      masterVolume.connect(ctx.destination);
      
      if (type === 'parry_trigger') {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain);
        gain.connect(masterVolume);
        
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(440, ctx.currentTime);
        osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.1);
        gain.gain.setValueAtTime(0.2, ctx.currentTime);
        gain.gain.linearRampToValueAtTime(0, ctx.currentTime + 0.1);
        
        osc.start();
        osc.stop(ctx.currentTime + 0.1);
      } else if (type === 'parry_success') {
        // Divine glass explosion sound + deep rumble
        const osc1 = ctx.createOscillator();
        const osc2 = ctx.createOscillator();
        const gain1 = ctx.createGain();
        const gain2 = ctx.createGain();
        
        osc1.connect(gain1);
        gain1.connect(masterVolume);
        osc2.connect(gain2);
        gain2.connect(masterVolume);
        
        // High frequency shimmering divine resonance
        osc1.type = 'sine';
        osc1.frequency.setValueAtTime(1200, ctx.currentTime);
        osc1.frequency.exponentialRampToValueAtTime(100, ctx.currentTime + 0.4);
        gain1.gain.setValueAtTime(0.5, ctx.currentTime);
        gain1.gain.linearRampToValueAtTime(0, ctx.currentTime + 0.4);
        
        // Heavy golden anvil strike metallic clang
        osc2.type = 'sawtooth';
        osc2.frequency.setValueAtTime(150, ctx.currentTime);
        osc2.frequency.exponentialRampToValueAtTime(40, ctx.currentTime + 0.3);
        gain2.gain.setValueAtTime(0.4, ctx.currentTime);
        gain2.gain.linearRampToValueAtTime(0, ctx.currentTime + 0.3);
        
        osc1.start();
        osc2.start();
        osc1.stop(ctx.currentTime + 0.45);
        osc2.stop(ctx.currentTime + 0.35);
      } else if (type === 'parry_fail') {
        // Dull heavy concrete crack sound
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain);
        gain.connect(masterVolume);
        
        osc.type = 'square';
        osc.frequency.setValueAtTime(110, ctx.currentTime);
        osc.frequency.linearRampToValueAtTime(30, ctx.currentTime + 0.25);
        gain.gain.setValueAtTime(0.6, ctx.currentTime);
        gain.gain.linearRampToValueAtTime(0, ctx.currentTime + 0.25);
        
        osc.start();
        osc.stop(ctx.currentTime + 0.3);
      } else if (type === 'attack_charge') {
        // Celestial rise humming sound
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain);
        gain.connect(masterVolume);
        
        osc.type = 'sine';
        osc.frequency.setValueAtTime(100, ctx.currentTime);
        osc.frequency.exponentialRampToValueAtTime(350, ctx.currentTime + 1.5);
        gain.gain.setValueAtTime(0.01, ctx.currentTime);
        gain.gain.linearRampToValueAtTime(0.2, ctx.currentTime + 1.2);
        gain.gain.linearRampToValueAtTime(0, ctx.currentTime + 1.5);
        
        osc.start();
        osc.stop(ctx.currentTime + 1.5);
      } else if (type === 'attack_fire') {
        // Celestial beam blast
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain);
        gain.connect(masterVolume);
        
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(600, ctx.currentTime);
        osc.frequency.exponentialRampToValueAtTime(150, ctx.currentTime + 0.3);
        gain.gain.setValueAtTime(0.3, ctx.currentTime);
        gain.gain.linearRampToValueAtTime(0, ctx.currentTime + 0.3);
        
        osc.start();
        osc.stop(ctx.currentTime + 0.35);
      } else if (type === 'swing') {
        // Real synthetic swoosh whoosh sound
        const bufferSize = ctx.sampleRate * 0.25;
        const b = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
        const data = b.getChannelData(0);
        for (let i = 0; i < bufferSize; i++) {
          data[i] = Math.random() * 2 - 1;
        }

        const noise = ctx.createBufferSource();
        noise.buffer = b;

        const filter = ctx.createBiquadFilter();
        filter.type = 'bandpass';
        filter.Q.value = 4.0;
        filter.frequency.setValueAtTime(950, ctx.currentTime);
        filter.frequency.exponentialRampToValueAtTime(160, ctx.currentTime + 0.22);

        const gainNode = ctx.createGain();
        gainNode.gain.setValueAtTime(0.85, ctx.currentTime);
        gainNode.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.22);

        noise.connect(filter);
        filter.connect(gainNode);
        gainNode.connect(masterVolume);

        noise.start();
        noise.stop(ctx.currentTime + 0.24);
      } else if (type === 'strike_success') {
        // Metallic sharp stone clink / sword hit resonance
        const bufferSize = ctx.sampleRate * 0.03;
        const b = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
        const data = b.getChannelData(0);
        for (let i = 0; i < bufferSize; i++) {
          data[i] = Math.random() * 2 - 1;
        }
        const hitNoise = ctx.createBufferSource();
        hitNoise.buffer = b;
        const hpFilter = ctx.createBiquadFilter();
        hpFilter.type = 'highpass';
        hpFilter.frequency.setValueAtTime(2200, ctx.currentTime);
        const noiseGain = ctx.createGain();
        noiseGain.gain.setValueAtTime(0.6, ctx.currentTime);
        noiseGain.gain.linearRampToValueAtTime(0, ctx.currentTime + 0.03);
        
        hitNoise.connect(hpFilter);
        hpFilter.connect(noiseGain);
        noiseGain.connect(masterVolume);

        const freqs = [1050, 1540, 2280, 3100];
        freqs.forEach((f, idx) => {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.connect(gain);
          gain.connect(masterVolume);

          osc.type = idx % 2 === 0 ? 'sine' : 'triangle';
          osc.frequency.setValueAtTime(f, ctx.currentTime);
          
          gain.gain.setValueAtTime(0.55 / freqs.length, ctx.currentTime);
          gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + (0.12 + idx * 0.04));

          osc.start();
          osc.stop(ctx.currentTime + 0.35);
        });

        hitNoise.start();
      } else if (type === 'step_rock') {
        // Crunchy limestone footstep crunch
        const bufferSize = ctx.sampleRate * 0.042;
        const b = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
        const data = b.getChannelData(0);
        for (let i = 0; i < bufferSize; i++) {
          data[i] = Math.random() * 2 - 1;
        }
        const crunchSource = ctx.createBufferSource();
        crunchSource.buffer = b;

        const lpFilter = ctx.createBiquadFilter();
        lpFilter.type = 'bandpass';
        lpFilter.frequency.setValueAtTime(260, ctx.currentTime);
        lpFilter.Q.value = 1.9;

        const crunchGain = ctx.createGain();
        crunchGain.gain.setValueAtTime(0.14, ctx.currentTime);
        crunchGain.gain.linearRampToValueAtTime(0, ctx.currentTime + 0.042);

        crunchSource.connect(lpFilter);
        lpFilter.connect(crunchGain);
        crunchGain.connect(masterVolume);

        crunchSource.start();

        const stompOsc = ctx.createOscillator();
        const stompGain = ctx.createGain();
        stompOsc.connect(stompGain);
        stompGain.connect(masterVolume);

        stompOsc.type = 'triangle';
        stompOsc.frequency.setValueAtTime(90, ctx.currentTime);
        stompOsc.frequency.linearRampToValueAtTime(40, ctx.currentTime + 0.042);

        stompGain.gain.setValueAtTime(0.16, ctx.currentTime);
        stompGain.gain.linearRampToValueAtTime(0, ctx.currentTime + 0.042);

        stompOsc.start();
        stompOsc.stop(ctx.currentTime + 0.05);
      } else if (type === 'jump') {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain);
        gain.connect(masterVolume);

        osc.type = 'triangle';
        osc.frequency.setValueAtTime(130, ctx.currentTime);
        osc.frequency.exponentialRampToValueAtTime(340, ctx.currentTime + 0.12);

        gain.gain.setValueAtTime(0.14, ctx.currentTime);
        gain.gain.linearRampToValueAtTime(0, ctx.currentTime + 0.12);

        osc.start();
        osc.stop(ctx.currentTime + 0.12);
      } else if (type === 'roll') {
        const bufferSize = ctx.sampleRate * 0.4;
        const b = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
        const data = b.getChannelData(0);
        for (let i = 0; i < bufferSize; i++) {
          data[i] = Math.random() * 2 - 1;
        }
        const rollNoise = ctx.createBufferSource();
        rollNoise.buffer = b;

        const filter = ctx.createBiquadFilter();
        filter.type = 'bandpass';
        filter.frequency.setValueAtTime(140, ctx.currentTime);
        filter.frequency.linearRampToValueAtTime(50, ctx.currentTime + 0.35);
        filter.Q.value = 1.0;

        const rollGain = ctx.createGain();
        rollGain.gain.setValueAtTime(0.16, ctx.currentTime);
        rollGain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.4);

        rollNoise.connect(filter);
        filter.connect(rollGain);
        rollGain.connect(masterVolume);

        rollNoise.start();
        rollNoise.stop(ctx.currentTime + 0.42);
      } else if (type === 'clash_metal') {
        // High-resonance ringing double sword deflection metal chime sound
        const freqs = [650, 880, 1020, 1450];
        freqs.forEach((f, idx) => {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.connect(gain);
          gain.connect(masterVolume);
          
          osc.type = idx % 2 === 0 ? 'sine' : 'triangle';
          osc.frequency.setValueAtTime(f, ctx.currentTime);
          osc.frequency.exponentialRampToValueAtTime(f * 0.98, ctx.currentTime + 0.6);
          
          gain.gain.setValueAtTime(0.3 / freqs.length, ctx.currentTime);
          gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + (0.5 + idx * 0.15));
          
          osc.start();
          osc.stop(ctx.currentTime + 0.9);
        });

        // Add a high-frequency transient metal strike
        const bufferSize = ctx.sampleRate * 0.05;
        const b = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
        const data = b.getChannelData(0);
        for (let i = 0; i < bufferSize; i++) {
          data[i] = Math.random() * 2 - 1;
        }
        const clashNoise = ctx.createBufferSource();
        clashNoise.buffer = b;
        const filter = ctx.createBiquadFilter();
        filter.type = 'highpass';
        filter.frequency.setValueAtTime(3200, ctx.currentTime);
        const noiseGain = ctx.createGain();
        noiseGain.gain.setValueAtTime(0.75, ctx.currentTime);
        noiseGain.gain.linearRampToValueAtTime(0, ctx.currentTime + 0.05);
        clashNoise.connect(filter);
        filter.connect(noiseGain);
        noiseGain.connect(masterVolume);
        clashNoise.start();
        clashNoise.stop(ctx.currentTime + 0.06);
      }
    } catch (e) {
      console.warn('Web Audio Playback blocked or unsupported:', e);
    }
  };

  // Helper trigger to run parry timing window manually via UI or Keypress
  const triggerParry = () => {
    const engine = engineRef.current;
    if (!engine || engine.playerHealth <= 0) return;
    
    // Only permit parry if we are NOT already parrying
    if (engine.parryActive) return;
    
    playSynthesizedSound('parry_trigger');
    
    // Set parry state tracking
    engine.parryActive = true;
    engine.parryWindowRemaining = 0.110; // Strict 110ms timing window
    setParryTimerActive(true);
    
    // Animate Shield rotation rapidly to parry posture
    const initialShieldRot = engine.shield.rotation.y;
    const initialShieldX = engine.shield.position.x;
    const initialShieldZ = engine.shield.position.z;
    
    // Trigger quick lift block
    new THREE.Vector3();
    engine.shield.rotation.y = initialShieldRot + 1.0; // Rotate forward angled
    engine.shield.position.x = initialShieldX + 0.15;
    engine.shield.position.z = initialShieldZ + 0.15;
    
    // Fast return after 110ms (window expires) + aesthetic finish (300ms total block hold)
    setTimeout(() => {
      const e = engineRef.current;
      if (e) {
        e.parryActive = false;
        setParryTimerActive(false);
        
        // Slower return back to idle state
        let returnStep = 0;
        const returnInterval = setInterval(() => {
          if (!e) {
            clearInterval(returnInterval);
            return;
          }
          returnStep += 1;
          const t = returnStep / 10;
          e.shield.rotation.y = THREE.MathUtils.lerp(initialShieldRot + 1.0, initialShieldRot, t);
          e.shield.position.x = THREE.MathUtils.lerp(initialShieldX + 0.15, initialShieldX, t);
          e.shield.position.z = THREE.MathUtils.lerp(initialShieldZ + 0.15, initialShieldZ, t);
          
          if (returnStep >= 10) {
            clearInterval(returnInterval);
          }
        }, 16);
      }
    }, 110);
  };

  // Handlers for Camera presets
  const applyCameraPreset = (preset: 'FRONTAL' | 'CROSS_CUT' | 'SHIELD_CLOSE' | 'CINEMATIC') => {
    const engine = engineRef.current;
    if (!engine) return;
    
    switch (preset) {
      case 'FRONTAL':
        engine.camOrbit.targetYaw = 0.0;
        engine.camOrbit.targetPitch = 0.25;
        engine.camOrbit.targetZoom = 8.5;
        break;
      case 'CROSS_CUT':
        engine.camOrbit.targetYaw = Math.PI / 2.5;
        engine.camOrbit.targetPitch = 0.12;
        engine.camOrbit.targetZoom = 8.0;
        break;
      case 'SHIELD_CLOSE':
        engine.camOrbit.targetYaw = Math.PI / 1.5;
        engine.camOrbit.targetPitch = 0.05;
        engine.camOrbit.targetZoom = 5.5;
        break;
      case 'CINEMATIC':
        engine.camOrbit.targetYaw = -Math.PI / 3;
        engine.camOrbit.targetPitch = 0.45;
        engine.camOrbit.targetZoom = 12.0;
        break;
    }
  };

  // Create beautiful procedural "ancient black/charcoal parched earth" canvas texture
  const generateBrickTexture = () => {
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 512;
    const ctx = canvas.getContext('2d')!;

    // Base extremely dark charcoal ash-black earth color
    ctx.fillStyle = '#111215';
    ctx.fillRect(0, 0, 512, 512);

    // Mottled dirt & ash variations representing old lowlands parched soot
    for (let i = 0; i < 450; i++) {
      const rx = Math.random() * 512;
      const ry = Math.random() * 512;
      const rRad = 4 + Math.random() * 35;
      const light = 8 + Math.random() * 14;
      ctx.fillStyle = `rgba(${light}, ${light + 1}, ${light + 3}, 0.22)`;
      ctx.beginPath();
      ctx.arc(rx, ry, rRad, 0, Math.PI * 2);
      ctx.fill();
    }

    // Crushed gravel and dark limestone shards splattered over the terrain
    for (let i = 0; i < 2200; i++) {
      const rx = Math.random() * 512;
      const ry = Math.random() * 512;
      const rSize = 1.2 + Math.random() * 3.5;
      const shade = 45 + Math.random() * 55;
      ctx.fillStyle = `rgba(${shade}, ${shade + 2}, ${shade + 4}, ${0.12 + Math.random() * 0.25})`;
      ctx.fillRect(rx, ry, rSize, rSize);
    }

    // Parched dry cracks & earth fissures
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.45)';
    ctx.lineWidth = 1.2;
    for (let c = 0; c < 18; c++) {
      ctx.beginPath();
      let cx = Math.random() * 512;
      let cy = Math.random() * 512;
      ctx.moveTo(cx, cy);
      for (let segment = 0; segment < 5; segment++) {
        cx += (Math.random() - 0.5) * 55;
        cy += (Math.random() - 0.5) * 55;
        ctx.lineTo(cx, cy);
      }
      ctx.stroke();
    }

    const texture = new THREE.CanvasTexture(canvas);
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    texture.repeat.set(24, 24); // Repeat nicely across wide arena
    return texture;
  };

  // Create beautiful procedural "ancient medieval weathered granite/cobblestone rock" canvas texture
  const generateRockTexture = () => {
    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 256;
    const ctx = canvas.getContext('2d')!;

    // Base dark medieval stone/cement grey
    ctx.fillStyle = '#656970';
    ctx.fillRect(0, 0, 256, 256);

    // Weathered building speckles (mottled grey, aged white, dark soot carbon stains)
    for (let i = 0; i < 3000; i++) {
      const rx = Math.random() * 256;
      const ry = Math.random() * 256;
      const rSize = 1 + Math.random() * 3;
      const isLight = Math.random() > 0.45;
      ctx.fillStyle = isLight 
        ? `rgba(235, 238, 245, ${0.12 + Math.random() * 0.18})` 
        : `rgba(20, 24, 32, ${0.15 + Math.random() * 0.22})`;
      ctx.fillRect(rx, ry, rSize, rSize);
    }

    // Heavy mortar and structural limestone block lines
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.24)';
    ctx.lineWidth = 1.8;
    for (let c = 0; c < 5; c++) {
      ctx.beginPath();
      ctx.moveTo(0, Math.random() * 256);
      ctx.lineTo(256, Math.random() * 256);
      ctx.stroke();
    }

    const texture = new THREE.CanvasTexture(canvas);
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    return texture;
  };

  // Create the procedural "cracked stone / orange glowing fissures" texture for failed block flashes
  const generateProceduralTextures = () => {
    // 128x128 pixel procedural texture with bright orange magma cracks
    const size = 128;
    const data = new Uint8Array(size * size * 4);
    
    for (let i = 0; i < size * size; i++) {
      const x = i % size;
      const y = Math.floor(i / size);
      
      // Base dark-gray stone gradient
      let r = 30 + Math.random() * 20;
      let g = 30 + Math.random() * 20;
      let b = 35 + Math.random() * 15;
      
      // Synthesize cracking veins (using multiple high-frequency lines)
      const noiseLine1 = Math.abs(Math.sin(x * 0.12) + Math.cos(y * 0.14));
      const noiseLine2 = Math.abs(Math.sin((x + y) * 0.08) - Math.cos((y - x) * 0.09));
      
      // If either line is near zero, render a hot molten orange crack
      if (noiseLine1 < 0.18 || noiseLine2 < 0.15) {
        r = 255;
        g = 100 + Math.random() * 80;
        b = 0;
      }
      
      const idx = i * 4;
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = 255;
    }
    
    const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
    texture.needsUpdate = true;
    return texture;
  };

  // Simulate incoming attack
  const simulateAttack = () => {
    const engine = engineRef.current;
    if (!engine || engine.attackState !== AttackState.IDLE) return;
    
    // Start Charging Sequence
    engine.attackState = AttackState.CHARGING;
    engine.attackTimer = 0;
    setLastParryResult('NONE');
    setStats(prev => ({ ...prev, totalAttacks: prev.totalAttacks + 1 }));
    playSynthesizedSound('attack_charge');
  };

  // Keyboard listener is now managed inside the main WebGL arena mounting lifecycle to ensure zero stale coordinate context.

  // Handle slow-mo flag change
  useEffect(() => {
    if (engineRef.current) {
      engineRef.current.timeScale = slowMo ? 0.15 : 1.0;
    }
  }, [slowMo]);

  // Main system builder
  useEffect(() => {
    if (gameState !== GameState.ARENA || !canvasRef.current) return;

    // 1. Initial Scene config - Mysterious dark cloudy sky of previous centuries
    const scene = new THREE.Scene();
    const skyColor = 0x121316; // Deep mystical ash gray-black sky
    scene.background = new THREE.Color(skyColor);
    scene.fog = new THREE.FogExp2(0x25282d, 0.012); // Gray mysterious horizon fog (not too much)

    // 2. Camera setup
    const camera = new THREE.PerspectiveCamera(
      45,
      canvasRef.current.clientWidth / canvasRef.current.clientHeight,
      0.1,
      1000
    );
    
    // 3. Renderer configuration
    const renderer = new THREE.WebGLRenderer({
      canvas: canvasRef.current,
      antialias: true,
      alpha: false,
      powerPreference: 'high-performance'
    });
    renderer.setSize(canvasRef.current.clientWidth, canvasRef.current.clientHeight, false);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    // 4. Lights: Gloomy, old-times historical sky illumination
    const ambientLight = new THREE.AmbientLight(0x3a404a, 1.4); // Dark twilight ambient sky tint
    scene.add(ambientLight);

    // Direct pale sun or moon filtering through dense storm clouds
    const sunLight = new THREE.DirectionalLight(0x737d8c, 2.8);
    sunLight.position.set(20, 45, -15);
    sunLight.castShadow = true;
    sunLight.shadow.mapSize.width = 1024;
    sunLight.shadow.mapSize.height = 1024;
    sunLight.shadow.bias = -0.0006;
    scene.add(sunLight);

    // Moody faint twilight highlight for architectural contrast
    const blueKeyLight = new THREE.PointLight(0x384a56, 1.0, 40);
    blueKeyLight.position.set(0, 12, -15);
    scene.add(blueKeyLight);

    const goldBackLight = new THREE.PointLight(0x3c382f, 0.7, 40);
    goldBackLight.position.set(-15, 10, 15);
    scene.add(goldBackLight);

    // Define exact procedural terrain height function
    const getTerrainHeight = (x: number, z: number): number => {
      const dist = Math.sqrt(x * x + z * z);
      let h = Math.sin(x * 0.05) * Math.cos(z * 0.05) * 1.8;
      h += Math.sin(x * 0.015) * 4.5 + Math.cos(z * 0.015) * 4.5;
      h += Math.sin(x * 0.45) * Math.cos(z * 0.45) * 0.12;
      if (dist < 18) {
        const flatRatio = dist / 18;
        h = h * (flatRatio * flatRatio);
      }
      return h;
    };

    // 5. Infinite rugged Lowlands terrain (parched black earth)
    const floorGroup = new THREE.Group();
    const floorGeo = new THREE.PlaneGeometry(320, 320, 80, 80);
    
    // Deform terrain with sines/cosines to represent magnificent natural lowlands and ravines using our helper
    const posAttr = floorGeo.attributes.position;
    for (let i = 0; i < posAttr.count; i++) {
      const vx = posAttr.getX(i);
      const vy = posAttr.getY(i);
      posAttr.setZ(i, getTerrainHeight(vx, vy));
    }
    floorGeo.computeVertexNormals();

    const brickTex = generateBrickTexture();
    const floorMat = new THREE.MeshStandardMaterial({
      map: brickTex,
      roughness: 0.9,
      metalness: 0.12,
    });
    const floor = new THREE.Mesh(floorGeo, floorMat);
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    floorGroup.add(floor);
    scene.add(floorGroup);

    // 5c. SPAWN THE CHESS SQUARE SPAWNPOINT (Checkered stone platform at center)
    const generateCheckerTexture = () => {
      const canv = document.createElement('canvas');
      canv.width = 128;
      canv.height = 128;
      const c = canv.getContext('2d')!;
      c.fillStyle = '#1c1d22';
      c.fillRect(0, 0, 128, 128);
      c.fillStyle = '#ffffff';
      const step = 32;
      for (let r = 0; r < 4; r++) {
        for (let cl = 0; cl < 4; cl++) {
          if ((r + cl) % 2 === 0) {
            c.fillRect(cl * step, r * step, step, step);
          }
        }
      }
      c.strokeStyle = '#dfb542'; // Gold border line
      c.lineWidth = 6;
      c.strokeRect(3, 3, 122, 122);
      const tex = new THREE.CanvasTexture(canv);
      return tex;
    };

    const chessSquareTex = generateCheckerTexture();
    const chessSquareGeo = new THREE.BoxGeometry(5.2, 0.16, 5.2);
    const chessSquareMat = new THREE.MeshStandardMaterial({
      map: chessSquareTex,
      roughness: 0.82,
      metalness: 0.18
    });
    const chessSquareMesh = new THREE.Mesh(chessSquareGeo, chessSquareMat);
    chessSquareMesh.position.set(0, 0.04, 0); // Nest neatly flat on center Chess Square
    chessSquareMesh.receiveShadow = true;
    scene.add(chessSquareMesh);

    // Build Impassable Stone Walls at the very edges of the 320x320 terrain (invisible/far corners)
    const perimeterWalls = new THREE.Group();
    const stoneTex = generateRockTexture();
    const wallMat = new THREE.MeshStandardMaterial({
      map: stoneTex,
      color: 0x222429, // Slate charred basalt stone
      roughness: 0.95,
      metalness: 0.1
    });

    const createWallColumn = (wx: number, wz: number) => {
      const hHeight = 8.5 + Math.random() * 5.5; // Taller walls at the very edge!
      const colGeo = new THREE.BoxGeometry(4.0, hHeight, 4.0);
      const col = new THREE.Mesh(colGeo, wallMat);
      col.position.set(wx, getTerrainHeight(wx, wz) + hHeight / 2 - 0.5, wz);
      col.castShadow = true;
      col.receiveShadow = true;
      perimeterWalls.add(col);

      // Slabs on top representing massive fortress edge ruins
      if (Math.random() > 0.4) {
        const topSlab = new THREE.Mesh(new THREE.BoxGeometry(4.6, 0.8, 4.6), wallMat);
        topSlab.position.set(wx, col.position.y + hHeight / 2 + 0.35, wz);
        topSlab.rotation.y = Math.random() * Math.PI;
        topSlab.castShadow = true;
        perimeterWalls.add(topSlab);
      }
    };

    const halfWidth = 158.0;
    const wallSpacing = 8.0; // Optimized spacing for massive distance walls
    // North & South walls
    for (let x = -halfWidth; x <= halfWidth; x += wallSpacing) {
      createWallColumn(x, -halfWidth);
      createWallColumn(x, halfWidth);
    }
    // East & West walls
    for (let z = -halfWidth; z <= halfWidth; z += wallSpacing) {
      createWallColumn(-halfWidth, z);
      createWallColumn(halfWidth, z);
    }
    scene.add(perimeterWalls);

    // 5b. SPAWN FALLEN BASALT ROCKS & COLLAPSED COLUMN RUINS (Ancient Mysterious Env)
    const debrisGroup = new THREE.Group();
    const stoneMat = new THREE.MeshStandardMaterial({
      map: stoneTex,
      roughness: 0.92,
      metalness: 0.08,
      color: 0x3d4045 // Old weathered, sooty gray basalt
    });

    for (let i = 0; i < 40; i++) {
      const angle = Math.random() * Math.PI * 2;
      const radius = 17.5 + Math.random() * 115;
      const px = Math.cos(angle) * radius;
      const pz = Math.sin(angle) * radius;

      // Rest perfectly on rugged wavy outer lowlands
      let py = getTerrainHeight(px, pz);

      const segmentChoice = Math.random();
      if (segmentChoice < 0.35) {
        // Tilted, broken column structures of fallen kingdoms
        const colHeight = 2.5 + Math.random() * 5.0;
        const colGeo = new THREE.CylinderGeometry(0.35 + Math.random() * 0.25, 0.4 + Math.random() * 0.25, colHeight, 8);
        const colMesh = new THREE.Mesh(colGeo, stoneMat);
        colMesh.castShadow = true;
        colMesh.receiveShadow = true;
        colMesh.position.set(px, py + colHeight / 2 - 0.2, pz);
        colMesh.rotation.set(
          (Math.random() - 0.5) * 0.5,
          Math.random() * Math.PI,
          (Math.random() - 0.5) * 0.5
        );
        debrisGroup.add(colMesh);

        // Scattered ring or base piece
        if (Math.random() > 0.4) {
          const pieceGeo = new THREE.CylinderGeometry(0.4, 0.4, 0.7, 8);
          const piece = new THREE.Mesh(pieceGeo, stoneMat);
          piece.castShadow = true;
          piece.receiveShadow = true;
          piece.position.set(px + (Math.random() - 0.5) * 2.5, py + 0.3, pz + (Math.random() - 0.5) * 2.5);
          piece.rotation.set(Math.PI / 2, Math.random() * Math.PI, Math.random() * 0.5);
          debrisGroup.add(piece);
        }
      } else if (segmentChoice < 0.7) {
        // Collapsed building blocks / monolithic slab shards
        const slabGeo = new THREE.BoxGeometry(1.0 + Math.random() * 2.5, 0.3 + Math.random() * 0.4, 1.0 + Math.random() * 2.5);
        const slab = new THREE.Mesh(slabGeo, stoneMat);
        slab.castShadow = true;
        slab.receiveShadow = true;
        slab.position.set(px, py + 0.15, pz);
        slab.rotation.set(
          (Math.random() - 0.5) * 0.6,
          Math.random() * Math.PI,
          (Math.random() - 0.5) * 0.6
        );
        debrisGroup.add(slab);
      } else {
        // Jagged, fractured basalt boulders resting in lowlands
        const boulderGeo = new THREE.DodecahedronGeometry(0.8 + Math.random() * 1.5, 0);
        const boulder = new THREE.Mesh(boulderGeo, stoneMat);
        boulder.castShadow = true;
        boulder.receiveShadow = true;
        boulder.scale.set(1.0, 0.5 + Math.random() * 0.5, 1.0);
        boulder.position.set(px, py + 0.2, pz);
        boulder.rotation.set(Math.random() * Math.PI, Math.random() * Math.PI, Math.random() * Math.PI);
        debrisGroup.add(boulder);
      }
    }
    scene.add(debrisGroup);

    // 5b. CREATE VOLUMETRIC FLOATING SKY CLOUDS
    const cloudsGroup = new THREE.Group();
    const cloudGeos = [
      new THREE.SphereGeometry(2.0, 7, 7),
      new THREE.SphereGeometry(2.8, 7, 7),
      new THREE.SphereGeometry(1.6, 7, 7)
    ];
    // Stormy dark cloud shader material (matte charcoal soft illumination)
    const cloudMat = new THREE.MeshLambertMaterial({
      color: 0x242830,
      transparent: true,
      opacity: 0.9,
      flatShading: true
    });

    const cloudList: Array<{ mesh: THREE.Group; speed: number }> = [];

    for (let c = 0; c < 14; c++) {
      const singleCloudGroup = new THREE.Group();
      const puffCount = 3 + Math.floor(Math.random() * 3);
      for (let pIdx = 0; pIdx < puffCount; pIdx++) {
        const puffScale = 0.75 + Math.random() * 0.65;
        const puffMesh = new THREE.Mesh(cloudGeos[Math.min(pIdx, 2)], cloudMat);
        puffMesh.scale.set(puffScale, puffScale * 0.68, puffScale * 0.75);
        puffMesh.position.set(
          (pIdx - puffCount / 2) * 1.8,
          (Math.random() - 0.5) * 0.45,
          (Math.random() - 0.5) * 0.65
        );
        singleCloudGroup.add(puffMesh);
      }
      // Position high in the air
      singleCloudGroup.position.set(
        (Math.random() - 0.5) * 70,
        14 + Math.random() * 8,
        (Math.random() - 0.5) * 70
      );
      cloudsGroup.add(singleCloudGroup);
      cloudList.push({
        mesh: singleCloudGroup,
        speed: 0.1 + Math.random() * 0.4
      });
    }
    scene.add(cloudsGroup);

    // 6. BUILD PROTAGONIST: ZEFIRO (Slimmed & Redesigned Aged Medieval Stone Knight Pawn)
    const zefiroGroup = new THREE.Group();
    zefiroGroup.position.set(0, 0, 0);
    const modelPivot = new THREE.Group();
    modelPivot.scale.set(0.65, 0.65, 0.65); // Scale character down to match grand arena proportions!
    zefiroGroup.add(modelPivot);

    // Beautiful procedural "ancient medieval weathered granite/cobblestone rock" material
    const rockTex = generateRockTexture();
    const steelMaterial = new THREE.MeshStandardMaterial({
      map: rockTex,
      color: 0xd6d7dc, // Slate medieval castle building gray mottled with white
      roughness: 0.85,
      metalness: 0.18,
      bumpScale: 0.05
    });
    
    // Standard Pawn bases:
    // Base segment (Sleek and slim architectural base cylinder)
    const zBaseGeo = new THREE.CylinderGeometry(0.32, 0.40, 0.16, 32);
    
    // Cracked alternative materials
    const crackedSkin = generateProceduralTextures();

    const zBase = new THREE.Mesh(zBaseGeo, steelMaterial);
    zBase.position.y = 0.08; // Standard pristine low-floating base
    zBase.castShadow = true;
    zBase.receiveShadow = true;
    modelPivot.add(zBase);

    // Flared cone center body (Sleek slender hourglass corset geometry)
    const zPawnBodyGeo = new THREE.CylinderGeometry(0.12, 0.24, 1.4, 32);
    const zPawnBody = new THREE.Mesh(zPawnBodyGeo, steelMaterial);
    zPawnBody.position.y = 0.08 + 0.70;
    zPawnBody.castShadow = true;
    zPawnBody.receiveShadow = true;
    modelPivot.add(zPawnBody);

    // Collar ring (torus shape, slimmed down)
    const zCollarGeo = new THREE.TorusGeometry(0.15, 0.025, 16, 32);
    const goldMetalMat = new THREE.MeshStandardMaterial({
      color: 0xeebb33, // High class gold
      metalness: 0.98,
      roughness: 0.1
    });
    const zCollar = new THREE.Mesh(zCollarGeo, goldMetalMat);
    zCollar.rotation.x = Math.PI / 2;
    zCollar.position.y = 1.42;
    zCollar.castShadow = true;
    modelPivot.add(zCollar);

    // Rounded neck connector (slimmed match)
    const zNeckGeo = new THREE.SphereGeometry(0.12, 16, 16);
    const zNeck = new THREE.Mesh(zNeckGeo, steelMaterial);
    zNeck.position.y = 1.48;
    modelPivot.add(zNeck);

    // **Detailed Aged-Stone Knight Helmet (Top)**
    const helmetGroup = new THREE.Group();
    helmetGroup.position.y = 1.68; // Set nicely sitting above neck

    // Skull dome (matte stone)
    const skullDomGeo = new THREE.SphereGeometry(0.18, 32, 32);
    const skullDome = new THREE.Mesh(skullDomGeo, steelMaterial);
    skullDome.castShadow = true;
    helmetGroup.add(skullDome);

    // Golden Knight Ridgeline (Solid majestic crown ridge, absolutely NO hair)
    const ridgeGeo = new THREE.BoxGeometry(0.025, 0.07, 0.28);
    const ridge = new THREE.Mesh(ridgeGeo, goldMetalMat);
    ridge.position.set(0, 0.16, -0.05);
    ridge.rotation.x = -Math.PI / 8;
    ridge.castShadow = true;
    helmetGroup.add(ridge);

    // Top Helmet Spire Spike (Solid iron/gold)
    const spikeGeo = new THREE.ConeGeometry(0.018, 0.15, 16);
    const spike = new THREE.Mesh(spikeGeo, goldMetalMat);
    spike.position.set(0, 0.22, 0);
    spike.rotation.z = 0.0;
    spike.castShadow = true;
    helmetGroup.add(spike);

    // Wing crests on helmet sides (sacred design, proportioned down)
    const wingCrestLGeo = new THREE.BoxGeometry(0.008, 0.12, 0.08);
    const wingCrestL = new THREE.Mesh(wingCrestLGeo, goldMetalMat);
    wingCrestL.position.set(0.16, 0.07, -0.03);
    wingCrestL.rotation.y = -Math.PI / 6;
    wingCrestL.rotation.z = -Math.PI / 8;
    wingCrestL.castShadow = true;

    const wingCrestR = wingCrestL.clone();
    wingCrestR.position.x = -0.16;
    wingCrestR.rotation.y = Math.PI / 6;
    wingCrestR.rotation.z = Math.PI / 8;
    helmetGroup.add(wingCrestL, wingCrestR);

    // Visor Shield overlay with vertical slits (Limestone and aged iron plate with bright cyan glow)
    const visorGroup = new THREE.Group();
    visorGroup.position.set(0, -0.01, 0.14);

    // Visor curved guard base (medieval gray weathered steel)
    const visorBaseGeo = new THREE.CylinderGeometry(0.17, 0.17, 0.12, 16, 1, false, -Math.PI / 3, Math.PI * 2 / 3);
    const visorSteel = new THREE.MeshStandardMaterial({
      color: 0xbac1cd, // light aged steel
      metalness: 0.45,
      roughness: 0.32
    });
    const visorBase = new THREE.Mesh(visorBaseGeo, visorSteel);
    visorBase.rotation.x = -Math.PI / 16;
    visorGroup.add(visorBase);

    // Glowing cyan visor eye slits
    const eyeCount = 4;
    for (let s = 0; s < eyeCount; s++) {
      const theta = -Math.PI/6 + (s / (eyeCount - 1)) * (Math.PI/3);
      const slitGeo = new THREE.BoxGeometry(0.008, 0.05, 0.006);
      const visorSlitGlow = new THREE.MeshBasicMaterial({ color: 0x00ffff });
      const slit = new THREE.Mesh(slitGeo, visorSlitGlow);
      
      slit.position.set(Math.sin(theta) * 0.18, 0, Math.cos(theta) * 0.18 - 0.13);
      slit.rotation.y = theta;
      visorGroup.add(slit);
    }
    helmetGroup.add(visorGroup);
    modelPivot.add(helmetGroup);

    // **ZEFIRO'S WEAPONS: SWORD & SHIELD (ENLARGED HIGH-DETAIL DESIGN)**
    
    // RIGHT HAND: Sharp Runic Cyan Greatsword
    const swordModel = new THREE.Group();
    swordModel.position.set(0.48, 0.65, 0.25);
    swordModel.rotation.set(-Math.PI / 5, Math.PI / 4, Math.PI / 10);
    swordModel.scale.set(1.3, 1.3, 1.3); // Scale up key sword size globally!

    // Handle Grip (Majestic double-handed grip wrapping)
    const hiltHandleGeo = new THREE.CylinderGeometry(0.045, 0.045, 0.45, 16);
    const leatherMat = new THREE.MeshStandardMaterial({ color: 0x241d1a, roughness: 0.85 });
    const hiltHandle = new THREE.Mesh(hiltHandleGeo, leatherMat);
    hiltHandle.position.y = -0.225;
    swordModel.add(hiltHandle);

    // Pommel end (golden base sphere, larger)
    const pommelGeo = new THREE.SphereGeometry(0.075, 16, 16);
    const pommel = new THREE.Mesh(pommelGeo, goldMetalMat);
    pommel.position.y = -0.45;
    swordModel.add(pommel);

    // Custom Golden Crossguard - Angel silhouette style (Wider and heavier)
    const guardMidGeo = new THREE.BoxGeometry(0.62, 0.07, 0.08);
    const guardMid = new THREE.Mesh(guardMidGeo, goldMetalMat);
    guardMid.castShadow = true;
    swordModel.add(guardMid);

    // Wing wing guard detail additions
    const wingGuardL = new THREE.Mesh(new THREE.ConeGeometry(0.06, 0.2, 16), goldMetalMat);
    wingGuardL.position.set(0.28, 0.09, 0);
    wingGuardL.rotation.z = -Math.PI / 3;
    const wingGuardR = wingGuardL.clone();
    wingGuardR.position.x = -0.28;
    wingGuardR.rotation.z = Math.PI / 3;
    swordModel.add(wingGuardL, wingGuardR);

    // Runic Core Jewel in Center of Crossguard (Shining Cyan!)
    const jewelGeo = new THREE.BoxGeometry(0.1, 0.1, 0.11);
    const jewelMat = new THREE.MeshBasicMaterial({ color: 0x00ffff });
    const jewel = new THREE.Mesh(jewelGeo, jewelMat);
    swordModel.add(jewel);

    // Sword Blade (longer flat silver-steel wedge shape using aged stone styling)
    const bladeGeo = new THREE.BoxGeometry(0.13, 1.85, 0.035);
    const blade = new THREE.Mesh(bladeGeo, new THREE.MeshStandardMaterial({
      color: 0x90949d, // Aged granite weathered steel gray
      map: rockTex,
      metalness: 0.65,
      roughness: 0.62
    }));
    blade.position.y = 0.925;
    blade.castShadow = true;
    swordModel.add(blade);

    // Runic fuller line down the center of the blade with soft Cyan emission!
    const fullerGeo = new THREE.BoxGeometry(0.022, 1.65, 0.042);
    const fullerMat = new THREE.MeshBasicMaterial({ color: 0x00e1ff });
    const fuller = new THREE.Mesh(fullerGeo, fullerMat);
    fuller.position.set(0, 0.925, 0);
    swordModel.add(fuller);

    modelPivot.add(swordModel);

    // LEFT HAND: Engraved Mythological Guard Shield (Heavier wing style)
    const shieldGroup = new THREE.Group();
    // Shield center joint
    shieldGroup.position.set(-0.48, 0.65, 0.25);
    shieldGroup.rotation.set(0.0, Math.PI / 4, 0.0);

    // Build the structural geometric shield face (angled hexagon plate grouping)
    const shieldOuterBase = new THREE.Group();

    // Weathered Limestone & Granite material for the shield plating
    const marblePlatMat = new THREE.MeshStandardMaterial({
      color: 0x90949d, // Medieval rock gray
      map: rockTex,
      roughness: 0.85,
      metalness: 0.22,
    });

    const bodyCenterGeo = new THREE.BoxGeometry(0.7, 1.0, 0.07);
    const shieldCenterPlate = new THREE.Mesh(bodyCenterGeo, marblePlatMat);
    shieldCenterPlate.castShadow = true;
    shieldCenterPlate.receiveShadow = true;
    shieldOuterBase.add(shieldCenterPlate);

    // Pointy bottom wedge
    const shieldBottomWedgeGeo = new THREE.ConeGeometry(0.35, 0.5, 4);
    const shieldBottom = new THREE.Mesh(shieldBottomWedgeGeo, marblePlatMat);
    shieldBottom.rotation.y = Math.PI / 4;
    shieldBottom.rotation.x = Math.PI;
    shieldBottom.position.y = -0.7;
    shieldBottom.scale.set(1.414, 1.0, 0.35);
    shieldBottom.castShadow = true;
    shieldOuterBase.add(shieldBottom);

    // Elegant Gold Trim outlines with mythological bird emblem overlay
    const mainCoreGoldMarkGeo = new THREE.BoxGeometry(0.12, 0.6, 0.09);
    const crossGoldMarkGeo = new THREE.BoxGeometry(0.48, 0.12, 0.09);
    
    const barV = new THREE.Mesh(mainCoreGoldMarkGeo, goldMetalMat);
    const barH = new THREE.Mesh(crossGoldMarkGeo, goldMetalMat);
    barH.position.y = 0.15;
    shieldOuterBase.add(barV, barH);

    // Gold borders Left & Right
    const borderLGeo = new THREE.BoxGeometry(0.05, 1.0, 0.1);
    const bl = new THREE.Mesh(borderLGeo, goldMetalMat);
    bl.position.set(0.35, 0, 0);
    const br = bl.clone();
    br.position.set(-0.35, 0, 0);
    shieldOuterBase.add(bl, br);

    shieldGroup.add(shieldOuterBase);
    modelPivot.add(shieldGroup);

    scene.add(zefiroGroup);

    // 7. BUILD FLOATING ANGEL ENEMY: OPTIMIZED OPHANIM WHEEL
    const enemyGroup = new THREE.Group();
    // Position orbiting behind Zefiro at about 8 meters
    enemyGroup.position.set(0, 3.5, -9.0);

    // Outer Thick Marble/Stone Wheel (Ring)
    const stoneWheelMat = new THREE.MeshStandardMaterial({
      color: 0x3d3c45, // Dark ancient sandstone marble
      roughness: 0.85,
      metalness: 0.3,
    });
    
    const wheelOuterGeo = new THREE.TorusGeometry(1.6, 0.22, 16, 64);
    const wheelOuter = new THREE.Mesh(wheelOuterGeo, stoneWheelMat);
    wheelOuter.castShadow = true;
    enemyGroup.add(wheelOuter);

    // Inner Concentric Wheel rotated offset (wheel-within-wheel)
    const wheelInnerGeo = new THREE.TorusGeometry(1.05, 0.14, 16, 48);
    const wheelInner = new THREE.Mesh(wheelInnerGeo, stoneWheelMat);
    wheelInner.castShadow = true;
    wheelInner.rotation.y = Math.PI / 2; // Perpendicular alignment
    enemyGroup.add(wheelInner);

    // Detailed Feathered angel wings projecting symmetrically on the sides (inspired by design references)
    const wingsGroup = new THREE.Group();
    
    // Generate layered wings made of white slabs
    const wingLayerCount = 4;
    for (let side = -1; side <= 1; side += 2) {
      if (side === 0) continue;
      
      const singleWing = new THREE.Group();
      for (let w = 0; w < wingLayerCount; w++) {
        const wingPlateGeo = new THREE.BoxGeometry(0.8 - w * 0.12, 0.18, 0.02);
        const wingPlateMat = new THREE.MeshStandardMaterial({
          color: 0xffffff,
          emissive: 0xeeeeff,
          emissiveIntensity: 0.12,
          roughness: 0.45
        });
        const feather = new THREE.Mesh(wingPlateGeo, wingPlateMat);
        
        // Arrange sequentially mimicking overlapping feathers
        feather.position.set(
          side * (1.8 + w * 0.35), 
          0.3 - w * 0.20, 
          w * -0.05
        );
        feather.rotation.z = side * (-Math.PI / 10 + w * 0.14);
        singleWing.add(feather);
      }
      wingsGroup.add(singleWing);
    }
    enemyGroup.add(wingsGroup);

    // Center Core Eye (Bright intense blue glow)
    const eyeCoreGeo = new THREE.SphereGeometry(0.38, 32, 32);
    const eyeCoreMat = new THREE.MeshStandardMaterial({
      color: 0x00a8ff,
      emissive: 0x00d2ff,
      emissiveIntensity: 4.0,
      roughness: 0.05
    });
    const eyeCore = new THREE.Mesh(eyeCoreGeo, eyeCoreMat);
    enemyGroup.add(eyeCore);

    // Add extra tiny orbits to mimic sacred visual complexity
    const ringGlowGeo = new THREE.RingGeometry(0.48, 0.52, 32);
    const ringGlowMat = new THREE.MeshBasicMaterial({ color: 0x00ffff, side: THREE.DoubleSide });
    const ringGlow = new THREE.Mesh(ringGlowGeo, ringGlowMat);
    enemyGroup.add(ringGlow);

    enemyGroup.visible = false;
    scene.add(enemyGroup);

    // Projectile Launch Group container
    const projectilesGroup = new THREE.Group();
    scene.add(projectilesGroup);

    // 8. CUSTOM SHADOW-COMPATIBLE POINT PARTICLES & SPARKS ENGINE
    // Standard pool array to track dynamic visual particles
    const activeParticles: Array<{
      mesh: THREE.Mesh | THREE.Points;
      velocity: THREE.Vector3;
      life: number;
      maxLife: number;
      type: 'spark' | 'dust' | 'ring';
    }> = [];


    // 9. ANIMATION, POSITIONING & MOUSE LOOP CONFIGURATIONS
    const engineConfig: any = {
      scene,
      camera,
      renderer,
      zefiro: zefiroGroup,
      modelPivot: modelPivot,
      enemy: enemyGroup,
      shield: shieldGroup,
      sword: swordModel,
      pawnBody: zPawnBody,
      crackedTexture: crackedSkin,
      normalTexture: (steelMaterial.map as THREE.DataTexture) || THREE.Texture.DEFAULT_IMAGE,
      projectiles: [],
      particles: activeParticles,
      timeScale: slowMo ? 0.15 : 1.0,
      camOrbit: {
        yaw: 0.0,
        pitch: 0.20,
        zoom: 10.5,
        targetYaw: 0.5,
        targetPitch: 0.18,
        targetZoom: 10.5,
        shakeIntensity: 0.0,
        shakeDecay: 0.90,
        shakeVector: new THREE.Vector3()
      },
      keysPressed: {} as { [key: string]: boolean },
      touchJoystickDir: { x: 0, y: 0 },
      isDragging: false,
      prevMousePos: { x: 0, y: 0 },
      attackState: AttackState.IDLE,
      attackTimer: 0,
      parryActive: false,
      parryWindowRemaining: 0,
      hitStopFrames: 0,
      knockback: 0,
      playerHealth: 100,
      bossHealth: 100,
      enemies: [] as any[],
      player: {
        position: zefiroGroup.position,
        velocity: new THREE.Vector3(),
        yVelocity: 0,
        isJumping: false,
        isRolling: false,
        rollTimer: 0,
        rollCooldown: 0,
        rollDirection: new THREE.Vector3(),
        facingAngle: 0,
        isSlashing: false,
        slashTimer: 0,
        slashComboIdx: 0,
        comboResetTimer: 0,
        stepSmokeTimer: 0,
        hasHitEnemyThisSwing: false,
        maxSpeed: 7.5,
        rollSpeed: 26.8
      }
    };
    engineRef.current = engineConfig;

    // 6b. DEFINE THE "STONE SCAR" ENEMY CREATOR AND SPAWNER PATTERNS
    const createStoneSwordEnemy = () => {
      const group = new THREE.Group();
      
      const stoneMatLocal = new THREE.MeshStandardMaterial({
        map: rockTex,
        color: 0x3d4045, // Heavy weathered dark gray basalt stone
        roughness: 0.95,
        metalness: 0.05
      });
      
      // Merge multiple irregular rotated geometries to build a highly natural rugged stone boulder
      const mainRockGeo = new THREE.DodecahedronGeometry(0.85, 1);
      const mainRock = new THREE.Mesh(mainRockGeo, stoneMatLocal);
      mainRock.position.y = 0.85; // Float nicely above terrain
      mainRock.castShadow = true;
      mainRock.receiveShadow = true;
      group.add(mainRock);

      // Add 4 rocky side protrusions for a gorgeous organic craggy feel
      for (let s = 0; s < 4; s++) {
        const subGeo = new THREE.DodecahedronGeometry(0.35 + Math.random() * 0.3, 0);
        const subRock = new THREE.Mesh(subGeo, stoneMatLocal);
        subRock.position.set(
          (Math.random() - 0.5) * 1.0,
          0.85 + (Math.random() - 0.5) * 0.8,
          (Math.random() - 0.5) * 1.0
        );
        subRock.rotation.set(
          Math.random() * Math.PI,
          Math.random() * Math.PI,
          Math.random() * Math.PI
        );
        subRock.castShadow = true;
        subRock.receiveShadow = true;
        group.add(subRock);
      }

      // Add a single horizontal deep fissure glowing with vibrant cyan runic energy
      const energyGeo = new THREE.BoxGeometry(1.28, 0.06, 1.28);
      const energyMat = new THREE.MeshBasicMaterial({ color: 0x00ffff, transparent: true, opacity: 0.95 });
      const energyCrack = new THREE.Mesh(energyGeo, energyMat);
      energyCrack.position.set(0, 0.85, 0);
      group.add(energyCrack);

      // Attach dummy swordPivot so old references in logic don't throw syntax errors
      const dPivot = new THREE.Group();
      dPivot.position.set(0, 0.85, 0);
      group.add(dPivot);
      (group as any).swordPivot = dPivot;
      
      group.scale.set(1.15, 1.15, 1.15); // Imposing rocky appearance
      return group;
    };

    const respawnSingleStoneEnemyFarAway = (enemy: any) => {
      // Create a brand new boulder
      const eGroup = createStoneSwordEnemy();
      // Scatter extremely far away to respect massive area scale
      const angle = Math.random() * Math.PI * 2;
      const radius = 60.0 + Math.random() * 85.0; // Distant margins
      const px = Math.cos(angle) * radius;
      const pz = Math.sin(angle) * radius;
      const py = getTerrainHeight(px, pz);
      eGroup.position.set(px, py, pz);
      scene.add(eGroup);
      
      enemy.group = eGroup;
      enemy.health = 100;
      enemy.maxHealth = 100;
      enemy.state = 'roam';
      enemy.timer = Math.random() * 3.5;
      enemy.roamTarget.set(
        (Math.random() - 0.5) * 280,
        0,
        (Math.random() - 0.5) * 280
      );
      enemy.speed = 1.6 + Math.random() * 1.4;
      enemy.damageCooldown = 1.0;
    };

    const spawnTenEnemies = () => {
      // Clear previous
      if (engineConfig.enemies) {
        engineConfig.enemies.forEach(e => {
          scene.remove(e.group);
          e.group.traverse((obj) => {
            if (obj instanceof THREE.Mesh) {
              obj.geometry.dispose();
              if (Array.isArray(obj.material)) obj.material.forEach(m => m.dispose());
              else obj.material.dispose();
            }
          });
        });
      }
      engineConfig.enemies = [];
      
      for (let i = 0; i < 10; i++) {
        const eGroup = createStoneSwordEnemy();
        // Disperse over huge bounds so you only find 1 or 2 as you explore
        const angle = Math.random() * Math.PI * 2;
        const radius = 22.0 + Math.random() * 115.0;
        const px = Math.cos(angle) * radius;
        const pz = Math.sin(angle) * radius;
        const py = getTerrainHeight(px, pz);
        eGroup.position.set(px, py, pz);
        scene.add(eGroup);
        
        engineConfig.enemies.push({
          group: eGroup,
          health: 100,
          maxHealth: 100,
          state: 'roam',
          timer: Math.random() * 3.5,
          roamTarget: new THREE.Vector3(
            (Math.random() - 0.5) * 280,
            0,
            (Math.random() - 0.5) * 280
          ),
          speed: 1.5 + Math.random() * 1.5,
          damageCooldown: 0
        });
      }
      setBossHealth(100);
    };

    // First spawn execution immediately
    spawnTenEnemies();

    // Direct Event listeners for mouse tracking orbital camera with Pointer Lock support (Dark Souls Style)
    const onCanvasClick = () => {
      if (document.pointerLockElement !== canvasEl) {
        canvasEl.requestPointerLock();
      }
    };

    const onMouseDown = (e: MouseEvent) => {
      engineConfig.isDragging = true;
      engineConfig.prevMousePos = { x: e.clientX, y: e.clientY };
    };

    const onMouseMove = (e: MouseEvent) => {
      const isLocked = document.pointerLockElement === canvasEl;
      if (isLocked || engineConfig.isDragging) {
        const movementX = isLocked ? e.movementX : (e.clientX - engineConfig.prevMousePos.x);
        const movementY = isLocked ? e.movementY : (e.clientY - engineConfig.prevMousePos.y);
        
        // Calibrate look sensitivity (pointer lock has raw precise delta movement)
        const sens = isLocked ? 0.0022 : 0.006;
        engineConfig.camOrbit.targetYaw -= movementX * sens;
        engineConfig.camOrbit.targetPitch += movementY * sens;
        
        // Strict boundary constraints for perfect game feel: avoid dipping below floor or flipping over
        engineConfig.camOrbit.targetPitch = Math.max(-0.25, Math.min(Math.PI / 3, engineConfig.camOrbit.targetPitch));
      }
      
      engineConfig.prevMousePos = { x: e.clientX, y: e.clientY };
    };

    const onMouseUp = () => {
      engineConfig.isDragging = false;
    };

    const onWheel = (e: WheelEvent) => {
      // Smooth tracking of forward / backward relative zoom bounds
      engineConfig.camOrbit.targetZoom += e.deltaY * 0.004;
      engineConfig.camOrbit.targetZoom = Math.max(2.5, Math.min(22.0, engineConfig.camOrbit.targetZoom));
    };

    const onPointerLockChange = () => {
      setIsPointerLocked(document.pointerLockElement === canvasEl);
    };

    // Helper: calculate WASD & Arrow movement direction relative to camera
    const getWasmMoveDir = () => {
      if (engineConfig.playerHealth <= 0) return new THREE.Vector3();
      const keys = engineConfig.keysPressed;
      const dir = new THREE.Vector3();
      
      let forwardValue = 0;
      let rightValue = 0;
      
      if (keys['ArrowUp'] || keys['KeyW']) forwardValue += 1;
      if (keys['ArrowDown'] || keys['KeyS']) forwardValue -= 1;
      if (keys['ArrowLeft'] || keys['KeyA']) rightValue -= 1;
      if (keys['ArrowRight'] || keys['KeyD']) rightValue += 1;
      
      if (engineConfig.touchJoystickDir) {
        forwardValue += engineConfig.touchJoystickDir.y;
        rightValue += engineConfig.touchJoystickDir.x;
      }
      
      if (forwardValue !== 0 || rightValue !== 0) {
        // Project camera vectors horizontally onto Ground
        const camForward = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
        camForward.y = 0;
        camForward.normalize();
        
        const camRight = new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion);
        camRight.y = 0;
        camRight.normalize();
        
        dir.addScaledVector(camForward, forwardValue);
        dir.addScaledVector(camRight, rightValue);
      }
      return dir;
    };

    // Action execution helpers
    const triggerJump = () => {
      if (engineConfig.playerHealth <= 0) return;
      const p = engineConfig.player;
      if (p.isJumping || p.isRolling) return;
      p.isJumping = true;
      p.yVelocity = 11.5;
      playSynthesizedSound('jump');
      spawnLandingDust(zefiroGroup.position, 10);
    };

    const triggerDashRoll = () => {
      if (engineConfig.playerHealth <= 0) return;
      const p = engineConfig.player;
      if (p.isRolling || p.rollCooldown > 0) return;
      p.isRolling = true;
      p.rollTimer = 0.65;
      p.rollCooldown = 0.9;
      
      const moveDir = getWasmMoveDir();
      if (moveDir.lengthSq() > 0.01) {
        p.rollDirection.copy(moveDir).normalize();
      } else {
        p.rollDirection.set(Math.sin(p.facingAngle), 0, Math.cos(p.facingAngle)).normalize();
      }
      
      playSynthesizedSound('roll');
    };

    const triggerSlashAttack = () => {
      if (engineConfig.playerHealth <= 0) return;
      const p = engineConfig.player;
      if (p.isSlashing && p.slashTimer > 0.1) return; // Allow small buffering
      
      if (p.comboResetTimer > 0) {
        p.slashComboIdx = (p.slashComboIdx + 1) % 3;
      } else {
        p.slashComboIdx = 0;
      }
      
      p.isSlashing = true;
      p.slashTimer = 0.35;
      p.comboResetTimer = 0.95;
      p.hasHitEnemyThisSwing = false;
      
      // Play custom swing sound for dynamic sword action
      playSynthesizedSound('swing');
      
      spawnSlashCrescent(p.slashComboIdx);
      
      if (p.slashComboIdx === 2) {
        const forward = new THREE.Vector3(Math.sin(p.facingAngle), 0, Math.cos(p.facingAngle)).normalize();
         p.velocity.addScaledVector(forward, 6.0);
         engineConfig.camOrbit.shakeIntensity = 0.18;
      }
    };

    const spawnSlashCrescent = (comboIdx: number) => {
      const p = engineConfig.player;
      const angleStart = comboIdx === 0 ? 0.7 : (comboIdx === 1 ? -0.7 : -0.15);
      const angleEnd = comboIdx === 0 ? -1.3 : (comboIdx === 1 ? 1.3 : 0.15);
      const yaw = p.facingAngle;
      
      for (let i = 0; i < 9; i++) {
        const pct = i / 8;
        const currentAngle = angleStart + (angleEnd - angleStart) * pct;
        const ribbonGeo = new THREE.PlaneGeometry(0.20, 0.90); // slightly wider trail
        const ribbonMat = new THREE.MeshBasicMaterial({
          color: 0x00ffff, // Beautiful pure magic cyan
          transparent: true,
          opacity: 0.9,
          blending: THREE.AdditiveBlending,
          side: THREE.DoubleSide
        });
        const rMesh = new THREE.Mesh(ribbonGeo, ribbonMat);
        const radius = comboIdx === 2 ? 2.1 : 1.65; // wider radius sweeps
        const localX = Math.sin(currentAngle) * radius;
        const localZ = Math.cos(currentAngle) * radius;
        
        const worldX = localX * Math.cos(yaw) + localZ * Math.sin(yaw);
        const worldZ = -localX * Math.sin(yaw) + localZ * Math.cos(yaw);
        
        rMesh.position.set(
          p.position.x + worldX,
          p.position.y + 1.1 + (comboIdx === 2 ? (0.6 - pct * 1.5) : (pct - 0.5) * 0.25),
          p.position.z + worldZ
        );
        
        rMesh.rotation.y = yaw + currentAngle + (comboIdx === 2 ? Math.PI / 2 : 0);
        rMesh.rotation.x = comboIdx === 2 ? Math.PI / 2 : 0.35;
        
        scene.add(rMesh);
        
        activeParticles.push({
          mesh: rMesh,
          velocity: new THREE.Vector3(0, 0, 0),
          life: 0.12 + pct * 0.1,
          maxLife: 0.25,
          type: 'dust'
        });
      }

      // Shower of high-velocity glowing cyan magic sparkles
      const sparkCount = 10;
      for (let s = 0; s < sparkCount; s++) {
        const tAngle = angleStart + (angleEnd - angleStart) * (s / (sparkCount - 1)) + (Math.random() - 0.5) * 0.15;
        const radius = comboIdx === 2 ? 2.3 : 1.85;
        const localX = Math.sin(tAngle) * radius;
        const localZ = Math.cos(tAngle) * radius;
        
        const worldX = localX * Math.cos(yaw) + localZ * Math.sin(yaw);
        const worldZ = -localX * Math.sin(yaw) + localZ * Math.cos(yaw);

        // Flake sparkle body
        const sSize = 0.05 + Math.random() * 0.06;
        const sparkGeo = new THREE.BoxGeometry(sSize, sSize, sSize);
        const sparkMat = new THREE.MeshBasicMaterial({
          color: 0x00ffff,
          transparent: true,
          opacity: 0.95,
          blending: THREE.AdditiveBlending
        });
        const mSpark = new THREE.Mesh(sparkGeo, sparkMat);
        
        mSpark.position.set(
          p.position.x + worldX,
          p.position.y + 1.1 + (Math.random() - 0.5) * 0.4,
          p.position.z + worldZ
        );
        scene.add(mSpark);

        activeParticles.push({
          mesh: mSpark,
          velocity: new THREE.Vector3(
            Math.sin(yaw + tAngle) * (2.8 + Math.random() * 3.5),
            (Math.random() - 0.5) * 1.8 + (comboIdx === 2 ? 1.5 : 0.4),
            Math.cos(yaw + tAngle) * (2.8 + Math.random() * 3.5)
          ),
          life: 0.28 + Math.random() * 0.28,
          maxLife: 0.55,
          type: 'spark'
        });
      }
    };

    const spawnLandingDust = (pos: THREE.Vector3, count = 10) => {
      for (let i = 0; i < count; i++) {
        const dustGeo = new THREE.SphereGeometry(0.1 + Math.random() * 0.1, 8, 8);
        const dustMat = new THREE.MeshBasicMaterial({
          color: 0x888888,
          transparent: true,
          opacity: 0.5
        });
        const dMesh = new THREE.Mesh(dustGeo, dustMat);
        const angle = (i / count) * Math.PI * 2 + Math.random() * 0.2;
        const radius = 0.5 + Math.random() * 0.4;
        const px = pos.x + Math.cos(angle) * radius;
        const pz = pos.z + Math.sin(angle) * radius;
        const py = getTerrainHeight(px, pz) + 0.05;
        dMesh.position.set(px, py, pz);
        scene.add(dMesh);
        
        const velocity = new THREE.Vector3(
          Math.cos(angle) * (2.2 + Math.random() * 1.8),
          0.3 + Math.random() * 1.5,
          Math.sin(angle) * (2.2 + Math.random() * 1.8)
        );
        activeParticles.push({
          mesh: dMesh,
          velocity,
          life: 0.35 + Math.random() * 0.25,
          maxLife: 0.6,
          type: 'dust'
        });
      }
    };

    const spawnHitRing = (pos: THREE.Vector3) => {
      // Expanding visual halo ring
      const ringGeo = new THREE.RingGeometry(0.1, 1.25, 20);
      const ringMat = new THREE.MeshBasicMaterial({
        color: 0x22d3ee, // vibrant cyan
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.95,
        blending: THREE.AdditiveBlending
      });
      const ringMesh = new THREE.Mesh(ringGeo, ringMat);
      ringMesh.position.set(pos.x, pos.y + 0.12, pos.z);
      ringMesh.rotation.x = Math.PI / 2; // Lie flat on earth
      scene.add(ringMesh);
      
      activeParticles.push({
        mesh: ringMesh,
        velocity: new THREE.Vector3(0, 0, 0),
        life: 0.24,
        maxLife: 0.24,
        type: 'ring'
      });

      // Brief expanding explosive flash sphere
      const flashGeo = new THREE.SphereGeometry(0.4, 8, 8);
      const flashMat = new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.6,
        blending: THREE.AdditiveBlending
      });
      const flashMesh = new THREE.Mesh(flashGeo, flashMat);
      flashMesh.position.copy(pos);
      scene.add(flashMesh);

      activeParticles.push({
        mesh: flashMesh,
        velocity: new THREE.Vector3(0, 0, 0),
        life: 0.12,
        maxLife: 0.12,
        type: 'ring' // Reuse the ring scale and fade updater
      });
    };

    const spawnBossSparks = (pos: THREE.Vector3, count = 15) => {
      for (let s = 0; s < count; s++) {
        const sparkGeo = new THREE.BoxGeometry(0.08, 0.08, 0.08);
        const sparkMat = new THREE.MeshBasicMaterial({
          color: Math.random() > 0.4 ? 0xffbf00 : 0xffffff,
          transparent: true,
          opacity: 1.0
        });
        const spark = new THREE.Mesh(sparkGeo, sparkMat);
        spark.position.set(pos.x + (Math.random() - 0.5) * 0.2, pos.y + (Math.random() - 0.5) * 0.2, pos.z + (Math.random() - 0.5) * 0.2);
        scene.add(spark);
        
        const velocity = new THREE.Vector3(
          (Math.random() - 0.5) * 8.0,
          (Math.random() - 0.2) * 6.0 + 3.0,
          (Math.random() - 0.5) * 8.0
        );
        activeParticles.push({
          mesh: spark,
          velocity,
          life: 0.5 + Math.random() * 0.4,
          maxLife: 0.9,
          type: 'spark'
        });
      }
    };

    // Bind triggers to engineConfig so the React UI can execute them in mobile mode
    engineConfig.triggerJump = triggerJump;
    engineConfig.triggerDashRoll = triggerDashRoll;
    engineConfig.triggerSlashAttack = triggerSlashAttack;
    engineConfig.triggerParry = triggerParry;

    // Keyboard handlers
    const onKeyDown = (e: KeyboardEvent) => {
      engineConfig.keysPressed[e.code] = true;
      engineConfig.keysPressed[e.key] = true;
      
      if (e.key === 'Shift') {
        e.preventDefault();
        triggerParry();
      }
      if (e.code === 'Space') {
        e.preventDefault();
        triggerJump();
      }
      if (e.key === 'x' || e.key === 'X' || e.code === 'KeyX') {
        e.preventDefault();
        triggerSlashAttack();
      }
      if (e.key === 'z' || e.key === 'Z' || e.code === 'KeyZ') {
        e.preventDefault();
        triggerDashRoll();
      }
      if (e.key === 'p' || e.key === 'P' || e.code === 'KeyP' || e.key === 'Escape') {
        e.preventDefault();
        togglePause();
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      engineConfig.keysPressed[e.code] = false;
      engineConfig.keysPressed[e.key] = false;
    };

    // Touch Navigation/Camera Look controllers (pure minimalist and highly responsive)
    let touchStartPos = { x: 0, y: 0 };
    let isTouchingLook = false;

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length > 0) {
        const t = e.touches[0];
        touchStartPos = { x: t.clientX, y: t.clientY };
        isTouchingLook = true;
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!isTouchingLook || e.touches.length === 0) return;
      const t = e.touches[0];
      const deltaX = t.clientX - touchStartPos.x;
      const deltaY = t.clientY - touchStartPos.y;
      
      const sens = 0.0068; // customized high-response touch look sensitivity 
      engineConfig.camOrbit.targetYaw -= deltaX * sens;
      engineConfig.camOrbit.targetPitch += deltaY * sens;
      engineConfig.camOrbit.targetPitch = Math.max(-0.25, Math.min(Math.PI / 3, engineConfig.camOrbit.targetPitch));

      touchStartPos = { x: t.clientX, y: t.clientY };
    };

    const onTouchEnd = () => {
      isTouchingLook = false;
    };

    // Attach canvas events
    const canvasEl = canvasRef.current;
    canvasEl.addEventListener('touchstart', onTouchStart, { passive: true });
    canvasEl.addEventListener('touchmove', onTouchMove, { passive: true });
    canvasEl.addEventListener('touchend', onTouchEnd, { passive: true });
    canvasEl.addEventListener('touchcancel', onTouchEnd, { passive: true });

    canvasEl.addEventListener('mousedown', onMouseDown);
    canvasEl.addEventListener('click', onCanvasClick);
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    canvasEl.addEventListener('wheel', onWheel, { passive: true });
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    document.addEventListener('pointerlockchange', onPointerLockChange);

    // Handle initial resize calibration
    const resizeObserver = new ResizeObserver(() => {
      if (!canvasRef.current) return;
      const width = canvasRef.current.clientWidth;
      const height = canvasRef.current.clientHeight;
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      renderer.setSize(width, height, false);
    });
    resizeObserver.observe(canvasRef.current);

    // Initial positioning setup
    applyCameraPreset('FRONTAL');

    // 10. SYSTEM TICK: REAL-TIME FRAME RENDERING LOOP
    let animationFrameId: number;
    let clock = new THREE.Clock();

    const tick = () => {
      animationFrameId = requestAnimationFrame(tick);
      
      // If game is paused, render the current frame but do not advance clocks/physics
      if (isPausedRef.current) {
        renderer.render(scene, camera);
        return;
      }
      
      // Delta calculations based on clock
      let rawDelta = clock.getDelta();
      if (rawDelta > 0.1) rawDelta = 0.1; // Limit spike jumps
      
      // Override timeScale in case of game-over or boss defeat for dramatic cinematic flair
      if (engineConfig.playerHealth <= 0 || engineConfig.bossHealth <= 0) {
        engineConfig.timeScale = 0.20;
        
        // Remove hostile projectiles if boss is dead
        if (engineConfig.bossHealth <= 0 && engineConfig.projectiles.length > 0) {
          engineConfig.projectiles.forEach((proj) => {
            projectilesGroup.remove(proj);
          });
          engineConfig.projectiles = [];
        }
      } else {
        // Standard slow-mo handling
        engineConfig.timeScale = slowMo ? 0.15 : 1.0;
      }

      const dt = rawDelta * engineConfig.timeScale;

      // Handle hitstop freeze framework (creates absolute visceral punch feedback during parry hits)
      if (engineConfig.hitStopFrames > 0) {
        engineConfig.hitStopFrames--;
        return; // Halt render ticks
      }

      // Smooth camera orbit tracking (exponential decay interpolation)
      engineConfig.camOrbit.yaw = THREE.MathUtils.lerp(engineConfig.camOrbit.yaw, engineConfig.camOrbit.targetYaw, 6.0 * rawDelta);
      engineConfig.camOrbit.pitch = THREE.MathUtils.lerp(engineConfig.camOrbit.pitch, engineConfig.camOrbit.targetPitch, 6.0 * rawDelta);
      engineConfig.camOrbit.zoom = THREE.MathUtils.lerp(engineConfig.camOrbit.zoom, engineConfig.camOrbit.targetZoom, 5.0 * rawDelta);

      // Screenshake state processing
      if (engineConfig.camOrbit.shakeIntensity > 0.01) {
        engineConfig.camOrbit.shakeVector.set(
          (Math.random() - 0.5) * engineConfig.camOrbit.shakeIntensity,
          (Math.random() - 0.5) * engineConfig.camOrbit.shakeIntensity,
          (Math.random() - 0.5) * engineConfig.camOrbit.shakeIntensity
        );
        engineConfig.camOrbit.shakeIntensity *= engineConfig.camOrbit.shakeDecay;
      } else {
        engineConfig.camOrbit.shakeVector.set(0, 0, 0);
      }

      // Re-evaluate 3D coordinates based on spherical math tracking Zefiro's actual position
      const targetFocus = new THREE.Vector3(
        zefiroGroup.position.x,
        zefiroGroup.position.y + 1.2,
        zefiroGroup.position.z
      );
      
      // Calculate spherical offset position
      const offset = new THREE.Vector3(
        engineConfig.camOrbit.zoom * Math.sin(engineConfig.camOrbit.yaw) * Math.cos(engineConfig.camOrbit.pitch),
        engineConfig.camOrbit.zoom * Math.sin(engineConfig.camOrbit.pitch),
        engineConfig.camOrbit.zoom * Math.cos(engineConfig.camOrbit.yaw) * Math.cos(engineConfig.camOrbit.pitch)
      );

      // Injecting positions into default camera structure
      camera.position.copy(targetFocus).add(offset).add(engineConfig.camOrbit.shakeVector);
      camera.lookAt(targetFocus);

      // Infinity loop cloud gliding
      cloudList.forEach(cl => {
        cl.mesh.position.x += cl.speed * dt * 3.5;
        if (cl.mesh.position.x > 38) {
          cl.mesh.position.x = -38;
        }
      });

      // Micro procedural floating animations for hovering Angel enemy Wheel (suppressed when hidden but updated)
      const flightTime = clock.getElapsedTime();
      
      // Zefiro character physics and legs walking/running animations
      const p = engineConfig.player;

      // Update utility cooldown counters
      if (p.comboResetTimer > 0) p.comboResetTimer -= dt;
      if (p.rollCooldown > 0) p.rollCooldown -= dt;

      // 1. DYNAMIC TRANSLATION ON THE FLOOR
      let activeMoveDir = new THREE.Vector3();
      if (!p.isRolling) {
        activeMoveDir = getWasmMoveDir();
        if (activeMoveDir.lengthSq() > 0.01) {
          activeMoveDir.normalize();
          
          // Face the target direction smoothly avoiding quick angular flips
          const targetAngle = Math.atan2(activeMoveDir.x, activeMoveDir.z);
          let rawAngleDiff = targetAngle - p.facingAngle;
          while (rawAngleDiff < -Math.PI) rawAngleDiff += Math.PI * 2;
          while (rawAngleDiff > Math.PI) rawAngleDiff -= Math.PI * 2;
          p.facingAngle += rawAngleDiff * 14 * dt;

          zefiroGroup.position.x += activeMoveDir.x * p.maxSpeed * dt;
          zefiroGroup.position.z += activeMoveDir.z * p.maxSpeed * dt;

          // Camera Auto-Follow: rotate target camera yaw to center directly behind player running direction
          const goalYaw = targetAngle + Math.PI;
          let yawDiff = goalYaw - engineConfig.camOrbit.targetYaw;
          while (yawDiff < -Math.PI) yawDiff += Math.PI * 2;
          while (yawDiff > Math.PI) yawDiff -= Math.PI * 2;
          engineConfig.camOrbit.targetYaw += yawDiff * 1.8 * dt;

          // Heavy, intense dynamic soldier running/vibration gait
          const runFreq = 26.0;
          
          // Rhythmic heavy horse-like vertical nodding & bobbing along the trajectory
          modelPivot.position.y = Math.sin(flightTime * runFreq) * 0.18 + Math.abs(Math.sin(flightTime * runFreq)) * 0.10;
          
          // Heavy forward/backward pitching & nodding (just like charging horses, no left/right sway)
          modelPivot.rotation.x = 0.28 + Math.cos(flightTime * runFreq) * 0.22;
          modelPivot.rotation.y = 0;
          modelPivot.rotation.z = 0;
          
          // Ultra-intense high-frequency structural shudder/quaking along forward vector for pure power
          modelPivot.position.x = (Math.random() - 0.5) * 0.065;
          modelPivot.position.z = (Math.random() - 0.5) * 0.065;
 
          // Spawn "kicking the ground" red brick debris backward particles
          if (!p.isJumping) {
            p.stepSmokeTimer += dt;
            if (p.stepSmokeTimer >= 0.08) { // Dense high-frequency debris kicking!
              p.stepSmokeTimer = 0;
              playSynthesizedSound('step_rock');
              
              // Spawn beautiful basalt shards kicking backward
              const kickGeo = new THREE.BoxGeometry(0.05 + Math.random() * 0.08, 0.05 + Math.random() * 0.08, 0.05 + Math.random() * 0.08);
              const kickMat = new THREE.MeshBasicMaterial({ color: 0x2a2c32 }); // Dark charcoal grey basalt stone color
              const kickMesh = new THREE.Mesh(kickGeo, kickMat);
              
              // Position at bottom rim edge of floating pawn base
              const kx = zefiroGroup.position.x - activeMoveDir.x * 0.35;
              const kz = zefiroGroup.position.z - activeMoveDir.z * 0.35;
              kickMesh.position.set(
                kx, 
                getTerrainHeight(kx, kz) + 0.03, 
                kz
              );
              scene.add(kickMesh);
              
              activeParticles.push({
                mesh: kickMesh,
                velocity: new THREE.Vector3(
                  -activeMoveDir.x * (3.5 + Math.random() * 3.5) + (Math.random() - 0.5) * 0.6,
                  1.6 + Math.random() * 1.5,
                  -activeMoveDir.z * (3.5 + Math.random() * 3.5) + (Math.random() - 0.5) * 0.6
                ),
                life: 0.28,
                maxLife: 0.45,
                type: 'dust'
              });
            }
          }
        } else {
          // Idle ready stance layout, completely solid and static with no floaty drift
          modelPivot.position.set(0, 0, 0);
          modelPivot.rotation.set(0, 0, 0);
        }
      } else {
        // Roll Dash Translation
        zefiroGroup.position.x += p.rollDirection.x * p.rollSpeed * dt;
        zefiroGroup.position.z += p.rollDirection.z * p.rollSpeed * dt;

        // Camera Auto-Follow during rapid Dash rolling: trace target angle even faster
        const rollAngle = Math.atan2(p.rollDirection.x, p.rollDirection.z);
        const goalYaw = rollAngle + Math.PI;
        let yawDiff = goalYaw - engineConfig.camOrbit.targetYaw;
        while (yawDiff < -Math.PI) yawDiff += Math.PI * 2;
        while (yawDiff > Math.PI) yawDiff -= Math.PI * 2;
        engineConfig.camOrbit.targetYaw += yawDiff * 3.0 * dt;

        // Spawn beautiful trailing visual copies or dust puffs
        if (Math.random() < 0.4) {
          const trailGeo = new THREE.SphereGeometry(0.12, 6, 6);
          const trailMat = new THREE.MeshBasicMaterial({ color: 0xe0e5ff, transparent: true, opacity: 0.65 });
          const tMesh = new THREE.Mesh(trailGeo, trailMat);
          tMesh.position.set(zefiroGroup.position.x, zefiroGroup.position.y + 0.3 + Math.random() * 0.6, zefiroGroup.position.z);
          scene.add(tMesh);
          activeParticles.push({
            mesh: tMesh,
            velocity: new THREE.Vector3(0, 0.1, 0),
            life: 0.18,
            maxLife: 0.25,
            type: 'dust'
          });
        }
      }

      // Keep Character within stone arena perimeter (broadened outer corners)
      zefiroGroup.position.x = Math.max(-155.0, Math.min(155.0, zefiroGroup.position.x));
      zefiroGroup.position.z = Math.max(-155.0, Math.min(155.0, zefiroGroup.position.z));

      // Apply Facing direction YAW rotation
      zefiroGroup.rotation.y = p.facingAngle;

      // 2. JUMP GRAVITY SIMULATION & BLUE WIND TRAILS ("jump+dash")
      const currentGroundY = getTerrainHeight(zefiroGroup.position.x, zefiroGroup.position.z);
      if (p.isJumping) {
        p.yVelocity += -28 * dt; // gravity deceleration
        zefiroGroup.position.y += p.yVelocity * dt;
        
        // Tilt body dynamically: pitch up when rising and pitch down when falling!
        if (!p.isRolling) {
          modelPivot.rotation.x = -p.yVelocity * 0.035; 
        }

        // Spawn beautiful glowing cyan-blue wind-tunnel dash streak particles
        if (Math.random() < 0.45) {
          const windGeo = new THREE.BoxGeometry(0.04, 0.04, 0.65);
          const windMat = new THREE.MeshBasicMaterial({
            color: 0x00e1ff,
            transparent: true,
            opacity: 0.7,
            blending: THREE.AdditiveBlending
          });
          const windMesh = new THREE.Mesh(windGeo, windMat);
          windMesh.position.set(
            zefiroGroup.position.x + (Math.random() - 0.5) * 0.3,
            zefiroGroup.position.y + 0.5 + (Math.random() - 0.5) * 0.5,
            zefiroGroup.position.z + (Math.random() - 0.5) * 0.3
          );
          // Rotate wind to match move direction
          if (activeMoveDir && activeMoveDir.lengthSq() > 0.01) {
            windMesh.lookAt(windMesh.position.clone().add(activeMoveDir));
          }
          scene.add(windMesh);
          activeParticles.push({
            mesh: windMesh,
            velocity: new THREE.Vector3(0, -p.yVelocity * 0.2, 0),
            life: 0.12,
            maxLife: 0.22,
            type: 'dust'
          });
        }

        if (zefiroGroup.position.y <= currentGroundY) {
          zefiroGroup.position.y = currentGroundY;
          p.yVelocity = 0;
          p.isJumping = false;
          // Impact Landing
          spawnLandingDust(zefiroGroup.position, 12);
          playSynthesizedSound('step_rock');
          engineConfig.camOrbit.shakeIntensity = 0.09;
        }
      } else {
        // Automatically snap player Y coordinates to follow correct terrain height dynamically
        zefiroGroup.position.y = currentGroundY;
      }

      // 3. NINJA ROLL ROTATION ON THE PIVOT ("roll+floor")
      if (p.isRolling) {
        p.rollTimer -= dt;
        const rollRatio = p.rollTimer / 0.65;
        const rollPct = 1.0 - rollRatio; // 0 -> 1
        
        // Rise and flip gracefully rather than sinking into ground, clearing head and base perfectly
        modelPivot.position.y = 1.45 * Math.sin(rollPct * Math.PI); 
        
        // Rapid barrel roll rotation
        modelPivot.rotation.x = -rollPct * Math.PI * 2;
        modelPivot.rotation.z = Math.sin(rollPct * Math.PI) * 0.15; // clean slight diagonal tumble style
        
        // Grind dust trails along the black basalt floor
        if (Math.random() < 0.8) {
          const grindGeo = new THREE.BoxGeometry(0.06, 0.06, 0.06);
          const grindMat = new THREE.MeshBasicMaterial({ color: 0x3d4146, transparent: true, opacity: 0.8 }); // Basalt stone gray friction dust
          const grindMesh = new THREE.Mesh(grindGeo, grindMat);
          grindMesh.position.set(
            zefiroGroup.position.x + (Math.random() - 0.5) * 0.4,
            0.02,
            zefiroGroup.position.z + (Math.random() - 0.5) * 0.4
          );
          scene.add(grindMesh);
          activeParticles.push({
            mesh: grindMesh,
            velocity: new THREE.Vector3(
              -p.rollDirection.x * 2.5 + (Math.random() - 0.5) * 0.8,
              0.8 + Math.random() * 1.2,
              -p.rollDirection.z * 2.5 + (Math.random() - 0.5) * 0.8
            ),
            life: 0.15,
            maxLife: 0.3,
            type: 'dust'
          });
        }

        if (p.rollTimer <= 0) {
          p.isRolling = false;
          modelPivot.rotation.set(0, 0, 0);
          modelPivot.position.set(0, 0, 0);
        }
      }

      // 4. ACTIVE COMBAT SWORD SLASH ACTIONS (Pawn body emotion with intense forward-backward lunge)
      if (p.isSlashing) {
        p.slashTimer -= dt;
        const slashPct = 1.0 - (p.slashTimer / 0.35); // slice progress 0 -> 1

        if (p.slashComboIdx === 0) {
          // Dynamic right-to-left horizontal runic arc sweep
          const arc = -Math.PI / 3 + slashPct * Math.PI * 1.7;
          swordModel.position.set(Math.cos(arc) * 0.75, 0.48 + Math.sin(slashPct * Math.PI) * 0.24, Math.sin(arc) * 0.58 + 0.15);
          swordModel.rotation.set(-Math.PI / 4.5, arc - Math.PI / 2, (Math.PI / 3.2) * Math.sin(slashPct * Math.PI));

          // Body Emotion: Lunge forward and tip pitch downwards/forward aggressively!
          modelPivot.position.z = Math.sin(slashPct * Math.PI) * 0.38;
          modelPivot.rotation.x = Math.sin(slashPct * Math.PI) * 0.42; 
          modelPivot.rotation.y = (0.5 - slashPct) * 0.25;
          modelPivot.rotation.z = 0;
        } else if (p.slashComboIdx === 1) {
          // Energetic left-to-right reverse backhand runic slash
          const arc = Math.PI * 1.3 - slashPct * Math.PI * 1.7;
          swordModel.position.set(Math.cos(arc) * 0.75, 0.48 + Math.sin(slashPct * Math.PI) * 0.24, Math.sin(arc) * 0.58 + 0.15);
          swordModel.rotation.set(Math.PI / 4.5, arc + Math.PI / 2, -(Math.PI / 3.2) * Math.sin(slashPct * Math.PI));

          // Body Emotion: Recoil back slightly then lunge forward!
          modelPivot.position.z = Math.sin(slashPct * Math.PI) * 0.38;
          modelPivot.rotation.x = Math.sin(slashPct * Math.PI) * 0.42;
          modelPivot.rotation.y = (slashPct - 0.5) * 0.25;
          modelPivot.rotation.z = 0;
        } else {
          // Grand diagonal overhead runic jump thrust slam
          swordModel.position.set(0.10, 1.25 - slashPct * 1.8, 0.58 + Math.sin(slashPct * Math.PI) * 0.45);
          swordModel.rotation.set(-Math.PI / 3.2 + slashPct * Math.PI * 1.5, Math.PI / 3.5, Math.sin(slashPct * Math.PI) * 0.62);

          // Body Emotion: Hop into the air and slam down vertically and forward with maximum weight!
          modelPivot.position.y = Math.sin(slashPct * Math.PI) * 0.35;
          modelPivot.position.z = Math.sin(slashPct * Math.PI) * 0.55;
          modelPivot.rotation.x = -0.22 + Math.sin(slashPct * Math.PI) * 0.85;
          modelPivot.rotation.y = 0;
          modelPivot.rotation.z = 0;
          if (slashPct > 0.5) {
            // Intense landing impact physical shake
            modelPivot.position.x = (Math.random() - 0.5) * 0.05;
          }
        }

        // Mid-swing offensive damage checking
        if (slashPct >= 0.35 && slashPct <= 0.7 && !p.hasHitEnemyThisSwing) {
          const distXZ = Math.hypot(zefiroGroup.position.x - enemyGroup.position.x, zefiroGroup.position.z - enemyGroup.position.z);
          const distY = Math.abs(zefiroGroup.position.y + 1.0 - enemyGroup.position.y);
          if (distXZ < 2.5 && distY < 2.5) {
            p.hasHitEnemyThisSwing = true;
            
            // Boss takes recoil knockback
            enemyGroup.position.x += Math.sin(p.facingAngle) * 0.7;
            enemyGroup.position.z += Math.cos(p.facingAngle) * 0.7;

            eyeCoreMat.emissiveIntensity = 20.0;
            engineConfig.camOrbit.shakeIntensity = p.slashComboIdx === 2 ? 0.45 : 0.2;
            engineConfig.hitStopFrames = p.slashComboIdx === 2 ? 6 : 3;
            playSynthesizedSound('strike_success');

            // Spawn bright damage impact sparks
            const impactPos = new THREE.Vector3().copy(enemyGroup.position);
            impactPos.y -= 0.5;
            spawnBossSparks(impactPos, p.slashComboIdx === 2 ? 30 : 12);

            // Apply boss damage
            const dmg = p.slashComboIdx === 2 ? 10 : 5;
            engineConfig.bossHealth = Math.max(0, engineConfig.bossHealth - dmg);
            setBossHealth(engineConfig.bossHealth);
          }
        }

        if (p.slashTimer <= 0) {
          p.isSlashing = false;
          // RESTORE IDLE SWORD POSTURE SLANTED & READYTO LUNGE
          swordModel.position.set(0.42, 0.52, 0.40);
          swordModel.rotation.set(0.1, Math.PI / 3, -Math.PI / 4);
          modelPivot.position.set(0, 0, 0);
          modelPivot.rotation.set(0, 0, 0);
        }
      } else {
        // IDLE & RUNNING WEAPON PHYSICAL ANIMATIONS ("sword fizik+run" & "run+sword wing" & "make sword animation")
        if (!p.isRolling) {
          const moveDir = getWasmMoveDir();
          const runFactor = moveDir.lengthSq() > 0.01 ? 1.0 : 0.0;
          const runFreq = 26.0;
          
          if (runFactor > 0.01) {
            // Outstretched tight wind-wing layout for extreme run speed!
            const wingOsc = Math.sin(flightTime * runFreq);
            swordModel.position.set(
              0.55 + wingOsc * 0.08, 
              0.58 + Math.cos(flightTime * runFreq) * 0.06, 
              0.15 + Math.sin(flightTime * runFreq * 0.5) * 0.05
            );
            swordModel.rotation.set(
              -Math.PI / 3.2 + wingOsc * 0.08,
              Math.PI / 2.2 + Math.cos(flightTime * runFreq) * 0.05,
              Math.PI / 8 + wingOsc * 0.06
            );
          } else if (p.isJumping) {
            // Dragged back aerodynamically
            swordModel.position.set(0.42, 0.35, 0.05);
            swordModel.rotation.set(-Math.PI / 2.8, Math.PI / 6, Math.PI / 15);
          } else {
            // Completely static ready stance, zero floaty breathing drift!
            zefiroGroup.position.y = getTerrainHeight(zefiroGroup.position.x, zefiroGroup.position.z);
            zefiroGroup.rotation.y = p.facingAngle;
            
            swordModel.position.set(0.42, 0.52, 0.40);
            swordModel.rotation.set(0.1, Math.PI / 3, -Math.PI / 4);
          }
        }
      }

      // Hande recoil pushback deceleration
      if (engineConfig.knockback > 0.01) {
        const pushDir = new THREE.Vector3(0, 0, 1).applyAxisAngle(new THREE.Vector3(0, 1, 0), p.facingAngle);
        zefiroGroup.position.addScaledVector(pushDir, -engineConfig.knockback * dt * 8);
        engineConfig.knockback *= 0.9;
      }

      // 11. PROCESS COMBAT TIMERS & ATTACK STATE MACHINE
      if (engineConfig.attackState === AttackState.IDLE) {
        if (false) { // Disabled - peaceful exploration mode with no active boss
          engineConfig.attackTimer += dt;
          if (engineConfig.attackTimer >= 2.0) {
            engineConfig.attackState = AttackState.CHARGING;
            engineConfig.attackTimer = 0;
            setLastParryResult('NONE');
            setStats(prev => ({ ...prev, totalAttacks: prev.totalAttacks + 1 }));
            playSynthesizedSound('attack_charge');
          }
        }
      }

      if (engineConfig.attackState === AttackState.CHARGING) {
        engineConfig.attackTimer += dt;
        
        // Rapid charging rotation of the blue core
        wheelOuter.rotation.z += 8 * dt;
        wheelInner.rotation.x += 10 * dt;
        eyeCoreMat.emissiveIntensity = 8.0 + Math.sin(flightTime * 35) * 4.0;
        
        // Show expanding circular charge particles
        if (Math.random() < 0.2) {
          const ptGeo = new THREE.SphereGeometry(0.045, 8, 8);
          const ptMat = new THREE.MeshBasicMaterial({ color: 0x55ffcc, transparent: true, opacity: 0.8 });
          const pt = new THREE.Mesh(ptGeo, ptMat);
          pt.position.copy(enemyGroup.position);
          
          const angle = Math.random() * Math.PI * 2;
          const ptV = new THREE.Vector3(Math.cos(angle) * 1.5, Math.sin(angle) * 1.5, Math.random() - 0.5);
          scene.add(pt);
          
          engineConfig.particles.push({
            mesh: pt,
            velocity: ptV,
            life: 0.4,
            maxLife: 0.4,
            type: 'dust'
          });
        }

        if (engineConfig.attackTimer >= 1.5) {
          // Transition to Fire Spike flight
          engineConfig.attackState = AttackState.STRIKING;
          engineConfig.attackTimer = 0;
          playSynthesizedSound('attack_fire');

          // Build a beautiful Glowing Spear projectile (blue laser cylinder geometry)
          const spearGroup = new THREE.Group();
          spearGroup.position.copy(enemyGroup.position);
          spearGroup.position.y -= 0.5; // Fire near core height
          
          const spearMainGeo = new THREE.CylinderGeometry(0.015, 0.05, 1.3, 8);
          const spearMat = new THREE.MeshBasicMaterial({ color: 0x55eeff });
          const spearMain = new THREE.Mesh(spearMainGeo, spearMat);
          spearMain.rotation.x = Math.PI / 2; // Point forward
          spearGroup.add(spearMain);

          // Add glowing gold trailing flare bits
          const spearFlareGeo = new THREE.ConeGeometry(0.09, 0.4, 8);
          const spearFlareMat = new THREE.MeshBasicMaterial({ color: 0xffaa00 });
          const spearFlare = new THREE.Mesh(spearFlareGeo, spearFlareMat);
          spearFlare.position.z = 0.65; // Tail placement
          spearFlare.rotation.x = -Math.PI / 2;
          spearGroup.add(spearFlare);

          // Track movement heading vector pointing directly from enemy to player at moment of shoot!
          const targetPos = new THREE.Vector3(zefiroGroup.position.x, zefiroGroup.position.y + 0.9, zefiroGroup.position.z);
          const heading = new THREE.Vector3().subVectors(targetPos, spearGroup.position).normalize();
          (spearGroup as any).headingDir = heading;
          (spearGroup as any).isDeflected = false;
          
          // Rotate spear group to point forward along heading vector
          spearGroup.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), heading);

          projectilesGroup.add(spearGroup);
          engineConfig.projectiles.push(spearGroup);
        }
      }

      // Fly projectile and register hit collision
      if (engineConfig.attackState === AttackState.STRIKING) {
        // Move projectiles
        engineConfig.projectiles.forEach((proj, idx) => {
          const speed = 13.5 * projectileSpeed * dt;
          const headingDir = (proj as any).headingDir as THREE.Vector3;
          proj.position.addScaledVector(headingDir, speed);
          
          // Rotate slightly for projectile effect
          proj.rotation.z += 8 * dt;

          const isDeflected = (proj as any).isDeflected;

          if (!isDeflected) {
            // Distance check to player center
            const playerCenter = new THREE.Vector3(zefiroGroup.position.x, zefiroGroup.position.y + 1.0, zefiroGroup.position.z);
            const dist = proj.position.distanceTo(playerCenter);
            
            // If projectile is within player hit threshold bounds
            if (dist < 1.15) {
              // REMOVE PROJECTILE
              projectilesGroup.remove(proj);
              engineConfig.projectiles.splice(idx, 1);

              // EVALUATE PARRY COLLISION ACTION
              const isParryingActive = engineConfig.parryActive;
              
              if (isParryingActive) {
                // *** SUCCESSFUL PARRY RESOLVED AND DEFLECTED ***
                setLastParryResult('SUCCESS');
                setStats(prev => ({ ...prev, successfulParries: prev.successfulParries + 1 }));
                playSynthesizedSound('parry_success');

                // Sudden time-stop frame freeze (11 animation loops total)
                engineConfig.hitStopFrames = 11;
                
                // Extreme Screenshake blast trigger
                engineConfig.camOrbit.shakeIntensity = 0.65;
                
                // Create deflected return projectile
                const deflectProj = proj.clone();
                (deflectProj as any).isDeflected = true;
                
                const deflectHeading = new THREE.Vector3().subVectors(enemyGroup.position, proj.position).normalize();
                (deflectProj as any).headingDir = deflectHeading;
                deflectProj.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), deflectHeading);
                
                projectilesGroup.add(deflectProj);
                engineConfig.projectiles.push(deflectProj);

                // Spark visual burst: Massive explosion of golden/white divine energetic light particles
                const sparkCount = 45;
                for (let s = 0; s < sparkCount; s++) {
                  const sparkCubeGeo = new THREE.BoxGeometry(0.12, 0.12, 0.12);
                  const sparkCubeMat = new THREE.MeshBasicMaterial({
                    color: Math.random() > 0.4 ? 0xffea9d : 0xffffff,
                    transparent: true,
                    opacity: 1.0,
                    blending: THREE.AdditiveBlending
                  });
                  const sparkCube = new THREE.Mesh(sparkCubeGeo, sparkCubeMat);
                  sparkCube.position.copy(proj.position);
                  scene.add(sparkCube);

                  const vel = new THREE.Vector3(
                    (Math.random() - 0.5) * 12,
                    (Math.random() - 0.2) * 10 + 3,
                    (Math.random() - 0.5) * 12
                  );

                  activeParticles.push({
                    mesh: sparkCube,
                    velocity: vel,
                    life: 0.8 + Math.random() * 0.5,
                    maxLife: 1.3,
                    type: 'spark'
                  });
                }
              } else {
                // *** FAILED BLOCK RESOLVED ***
                setLastParryResult('FAILED');
                setStats(prev => ({ ...prev, failedBlocks: prev.failedBlocks + 1 }));
                engineConfig.playerHealth = Math.max(0, engineConfig.playerHealth - 15);
                setPlayerHealth(engineConfig.playerHealth);
                playSynthesizedSound('parry_fail');

                // Camera mild screen tremor
                engineConfig.camOrbit.shakeIntensity = 0.32;

                // Slide Zefiro back heavily 
                engineConfig.knockback = 0.42;

                // Simple soft red warning flash on damage
                (steelMaterial as any).color.setHex(0xff5555);
                steelMaterial.needsUpdate = true;

                // Revert armor back to pristine solid white after 450ms flash
                setTimeout(() => {
                  const e = engineRef.current;
                  if (e) {
                    (steelMaterial as any).color.setHex(0xffffff);
                    steelMaterial.needsUpdate = true;
                  }
                }, 450);

                // Erupt soft gray/white dust cloud
                spawnLandingDust(zefiroGroup.position, 16);
              }

              // Put Arena into Cooldown
              engineConfig.attackState = AttackState.COOLDOWN;
              engineConfig.attackTimer = 0.0;
            }
          } else {
            // Deflected Proj flying back to hit Ophanim Enemy Boss
            const distToEnemy = proj.position.distanceTo(enemyGroup.position);
            if (distToEnemy < 1.7) {
              projectilesGroup.remove(proj);
              engineConfig.projectiles.splice(idx, 1);

              playSynthesizedSound('parry_success'); // visceral blast sound
              engineConfig.camOrbit.shakeIntensity = 0.55;
              eyeCoreMat.emissiveIntensity = 25.0;

              // Boss recoil back
              enemyGroup.position.z -= 2.0;
              enemyGroup.position.y += 0.8;

              // Giant spark explosion on boss
              spawnBossSparks(enemyGroup.position, 45);

              // Apply boss damage
              engineConfig.bossHealth = Math.max(0, engineConfig.bossHealth - 15);
              setBossHealth(engineConfig.bossHealth);

              // Cooldown
              engineConfig.attackState = AttackState.COOLDOWN;
              engineConfig.attackTimer = 0.0;
            }
          }
        });

        // Cleanup projectile if it goes out of realistic range
        engineConfig.projectiles.forEach((proj, idx) => {
          if (proj.position.lengthSq() > 600) {
            projectilesGroup.remove(proj);
            engineConfig.projectiles.splice(idx, 1);
            engineConfig.attackState = AttackState.COOLDOWN;
            engineConfig.attackTimer = 0.0;
          }
        });
      }

      // 11b. CHESS SQUARE SPAWNPOINT HEAL & RESPAWN TRIGGERS
      const distToChessSquare = Math.hypot(zefiroGroup.position.x, zefiroGroup.position.z);
      if (distToChessSquare < 2.6) {
        // Heal snip Snaps player directly to max
        if (engineConfig.playerHealth < 100) {
          engineConfig.playerHealth = 100;
          setPlayerHealth(100);
          
          // Healing teal glowing up-pointing visual sprites
          for (let s = 0; s < 10; s++) {
            const healGeo = new THREE.DodecahedronGeometry(0.08, 0);
            const healMat = new THREE.MeshBasicMaterial({ color: 0x3cf3ff, transparent: true, opacity: 0.95 });
            const healMesh = new THREE.Mesh(healGeo, healMat);
            healMesh.position.set(
              zefiroGroup.position.x + (Math.random() - 0.5) * 2.5,
              zefiroGroup.position.y + 0.1 + Math.random() * 1.5,
              zefiroGroup.position.z + (Math.random() - 0.5) * 2.5
            );
            scene.add(healMesh);
            activeParticles.push({
              mesh: healMesh,
              velocity: new THREE.Vector3((Math.random() - 0.5) * 1.0, 2.0 + Math.random() * 2.5, (Math.random() - 0.5) * 1.0),
              life: 0.5,
              maxLife: 0.7,
              type: 'spark'
            });
          }
          playSynthesizedSound('parry_success');
        }

        // Stepped onchess square triggers respawn once
        if (!(engineConfig as any).playerWasOnChessSquare) {
          (engineConfig as any).playerWasOnChessSquare = true;
          spawnTenEnemies();
        }
      } else {
        (engineConfig as any).playerWasOnChessSquare = false;
      }

      // 11c. STONE SENTINEL MULTI-ENEMY COMPATIBILITY & REAL-TIME AI
      if (engineConfig.enemies) {
        const activeEnemies = engineConfig.enemies.filter(e => e.health > 0);
        
        // Sum health of remaining entities (kept internally, visual bar is hidden)
        const totalEnemyHealth = activeEnemies.reduce((acc, curr) => acc + curr.health, 0);
        const maxTotalHealth = engineConfig.enemies.length * 100;
        const mappedBossHealth = maxTotalHealth > 0 ? (totalEnemyHealth / maxTotalHealth) * 100 : 0;
        
        if (engineConfig.bossHealth !== Math.ceil(mappedBossHealth)) {
          engineConfig.bossHealth = Math.ceil(mappedBossHealth);
          setBossHealth(engineConfig.bossHealth);
        }

        activeEnemies.forEach(enemy => {
          const eGroup = enemy.group;
          if (enemy.damageCooldown > 0) {
            enemy.damageCooldown -= dt;
          }
          
          const playerPos = zefiroGroup.position;
          const distXZ = Math.hypot(eGroup.position.x - playerPos.x, eGroup.position.z - playerPos.z);
          const dirToPlayer = new THREE.Vector3().subVectors(playerPos, eGroup.position);
          dirToPlayer.y = 0;
          dirToPlayer.normalize();

          if (enemy.state === 'roam') {
            enemy.timer -= dt;
            let targetAngle = Math.atan2(dirToPlayer.x, dirToPlayer.z);
            
            if (distXZ > 14.0) {
              const dirToRoam = new THREE.Vector3().subVectors(enemy.roamTarget, eGroup.position);
              targetAngle = Math.atan2(dirToRoam.x, dirToRoam.z);
              eGroup.position.addScaledVector(dirToRoam.normalize(), enemy.speed * dt);
            } else {
              // Agro stalking chase
              eGroup.position.addScaledVector(dirToPlayer, enemy.speed * 1.35 * dt);
            }
            
            // Map height to wavy basalt valleys smoothly and float slightly
            const targetY = getTerrainHeight(eGroup.position.x, eGroup.position.z);
            eGroup.position.y = targetY + 0.12;
            eGroup.rotation.y = targetAngle;
            
            // Slow hover floating breath drift
            eGroup.position.y += Math.sin(flightTime * 4.0) * 0.14;

            if (distXZ < 2.2 && enemy.damageCooldown <= 0) {
              enemy.state = 'attack_charge';
              enemy.timer = 0.85;
              enemy.hasHitThisSwing = false;
              playSynthesizedSound('attack_charge');
            }

            if (enemy.timer <= 0) {
              enemy.timer = 3.0 + Math.random() * 5.0;
              enemy.roamTarget.set(
                (Math.random() - 0.5) * 280,
                0,
                (Math.random() - 0.5) * 280
              );
            }

          } else if (enemy.state === 'attack_charge') {
            enemy.timer -= dt;
            
            // Float higher and vibrate violently like a heavy charged sonic stone!
            const targetY = getTerrainHeight(eGroup.position.x, eGroup.position.z);
            eGroup.position.y = targetY + 1.25 + Math.sin(flightTime * 28) * 0.08;
            eGroup.rotation.y += 12 * dt; // Rapid hover rotation
            eGroup.rotation.x = Math.sin(flightTime * 20) * 0.15;

            if (enemy.timer <= 0) {
              enemy.state = 'attack_swing';
              enemy.timer = 0.32;
              playSynthesizedSound('swing');
            }

          } else if (enemy.state === 'attack_swing') {
            enemy.timer -= dt;
            const swingPct = (0.32 - enemy.timer) / 0.32;
            
            // Lunge violently directly forward like a physical heavy boulder collision!
            const lungeSpeed = 16.0;
            eGroup.position.addScaledVector(dirToPlayer, lungeSpeed * dt);
            eGroup.rotation.x += 18 * dt; // Heavy rolling/spinning rock!
            
            const targetY = getTerrainHeight(eGroup.position.x, eGroup.position.z);
            eGroup.position.y = targetY + 0.15 + Math.sin(swingPct * Math.PI) * 0.8;

            if (swingPct >= 0.2 && swingPct <= 0.8 && !enemy.hasHitThisSwing) {
              if (distXZ < 2.1) {
                enemy.hasHitThisSwing = true;
                const isPlayerSlashing = p.isSlashing && (1.0 - p.slashTimer / 0.35) >= 0.2 && (1.0 - p.slashTimer / 0.35) <= 0.8;

                if (isPlayerSlashing) {
                  // SIMULTANEOUS HIT CLANG!
                  playSynthesizedSound('clash_metal');
                  const collidePos = new THREE.Vector3().addVectors(zefiroGroup.position, eGroup.position).multiplyScalar(0.5);
                  collidePos.y += 0.8;

                  // Double cyan energetic particle impact sparkles & shockwave rings!
                  spawnHitRing(collidePos);

                  for (let s = 0; s < 30; s++) {
                    const sparkCubeGeo = new THREE.BoxGeometry(0.09, 0.09, 0.09);
                    const sparkCubeMat = new THREE.MeshBasicMaterial({ color: 0x00ffff, transparent: true, opacity: 1.0 });
                    const sparkCube = new THREE.Mesh(sparkCubeGeo, sparkCubeMat);
                    sparkCube.position.copy(collidePos);
                    scene.add(sparkCube);
                    activeParticles.push({
                      mesh: sparkCube,
                      velocity: new THREE.Vector3((Math.random() - 0.5) * 13, (Math.random() - 0.1) * 11 + 2, (Math.random() - 0.5) * 13),
                      life: 0.5 + Math.random() * 0.45,
                      maxLife: 0.95,
                      type: 'spark'
                    });
                  }

                  zefiroGroup.position.addScaledVector(dirToPlayer, -0.8);
                  eGroup.position.addScaledVector(dirToPlayer, 0.8);
                  engineConfig.camOrbit.shakeIntensity = 0.55;
                  engineConfig.hitStopFrames = 6; // Special combat stun freeze!

                } else if (engineConfig.parryActive) {
                  setLastParryResult('SUCCESS');
                  playSynthesizedSound('parry_success');
                  engineConfig.camOrbit.shakeIntensity = 0.65;
                  engineConfig.hitStopFrames = 8;
                  enemy.state = 'attack_cooldown';
                  enemy.timer = 1.4;
                  eGroup.position.addScaledVector(dirToPlayer, -2.0);
                  spawnLandingDust(eGroup.position, 15);

                } else {
                  engineConfig.playerHealth = Math.max(0, engineConfig.playerHealth - 12);
                  setPlayerHealth(engineConfig.playerHealth);
                  playSynthesizedSound('parry_fail');
                  engineConfig.camOrbit.shakeIntensity = 0.38;
                  engineConfig.knockback = 0.32;

                  // Crimson warning armor shader flash
                  (steelMaterial as any).color.setHex(0xff3333);
                  steelMaterial.needsUpdate = true;
                  setTimeout(() => {
                    (steelMaterial as any).color.setHex(0xffffff);
                    steelMaterial.needsUpdate = true;
                  }, 400);

                  spawnLandingDust(zefiroGroup.position, 8);
                }
              }
            }

            if (enemy.timer <= 0) {
              enemy.state = 'attack_cooldown';
              enemy.timer = 0.8 + Math.random() * 0.8;
            }

          } else if (enemy.state === 'attack_cooldown') {
            enemy.timer -= dt;
            // Dampen rotation and return to hover baseline
            eGroup.rotation.x *= 0.82;
            const targetY = getTerrainHeight(eGroup.position.x, eGroup.position.z);
            eGroup.position.y = targetY + 0.12;

            if (enemy.timer <= 0) {
              enemy.state = 'roam';
              enemy.timer = 0;
              enemy.damageCooldown = 1.6;
            }
          }
        });

        // 11d. PLAYER BULLET HIT DAMAGE TO STONE ENEMY BOULDERS
        if (p.isSlashing && (1.0 - p.slashTimer / 0.35) >= 0.35 && (1.0 - p.slashTimer / 0.35) <= 0.70 && !p.hasHitEnemyThisSwing) {
          activeEnemies.forEach(enemy => {
            const eGroup = enemy.group;
            const dXZ = Math.hypot(zefiroGroup.position.x - eGroup.position.x, zefiroGroup.position.z - eGroup.position.z);
            if (dXZ < 2.4) {
              p.hasHitEnemyThisSwing = true;
              enemy.health = Math.max(0, enemy.health - 34); // killed in 3 balanced swings
              playSynthesizedSound('strike_success');
              
              engineConfig.hitStopFrames = 5; // dynamic hitstop freeze!
              engineConfig.camOrbit.shakeIntensity = 0.45;

              // Gorgeous cyan hit particle blast and giant shockwave rings
              const hitSpot = new THREE.Vector3(eGroup.position.x, eGroup.position.y + 0.5, eGroup.position.z);
              spawnHitRing(hitSpot);

              for (let s = 0; s < 20; s++) {
                const spGeo = new THREE.BoxGeometry(0.1, 0.1, 0.1);
                const spMat = new THREE.MeshBasicMaterial({ color: 0x22d3ee, transparent: true, opacity: 1.0 });
                const sp = new THREE.Mesh(spGeo, spMat);
                sp.position.copy(hitSpot);
                scene.add(sp);
                activeParticles.push({
                  mesh: sp,
                  velocity: new THREE.Vector3((Math.random() - 0.5) * 10, 3.0 + Math.random() * 7.0, (Math.random() - 0.5) * 10),
                  life: 0.4 + Math.random() * 0.4,
                  maxLife: 0.8,
                  type: 'spark'
                });
              }

              eGroup.position.x += Math.sin(p.facingAngle) * 2.2;
              eGroup.position.z += Math.cos(p.facingAngle) * 2.2;

              if (enemy.health <= 0) {
                spawnLandingDust(eGroup.position, 25);
                scene.remove(eGroup);
                setStats(prev => ({ ...prev, totalAttacks: prev.totalAttacks + 1 }));
                
                // Dynamically respawn a replacement stone enemy far away so there's always 10 stones roaming the map!
                respawnSingleStoneEnemyFarAway(enemy);
              }
            }
          });
        }
      }

      // Cool off back to idle, reset enemy animations
      if (engineConfig.attackState === AttackState.COOLDOWN) {
        engineConfig.attackTimer += dt;
        if (engineConfig.attackTimer >= 1.2) {
          engineConfig.attackState = AttackState.IDLE;
        }
      }

      // 12. RUN DYNAMIC PARTICLES UPDATE ENGINE
      for (let pIdx = activeParticles.length - 1; pIdx >= 0; pIdx--) {
        const p = activeParticles[pIdx];
        p.life -= dt;
        
        // Kinematic translation position updates
        p.mesh.position.addScaledVector(p.velocity, dt);

        if (p.type === 'spark') {
          // Micro gravity fall to physical sparks
          p.velocity.y -= 25 * dt;
          p.velocity.multiplyScalar(0.98); // Drag
          p.mesh.scale.multiplyScalar(0.96); // Shring
          
          // Shimmer rotation
          p.mesh.rotation.x += 4 * dt;
          p.mesh.rotation.y += 4 * dt;
        } else if (p.type === 'ring') {
          // Rapid organic expansion and fade out for combat impacts!
          const scalePct = 1.0 - (p.life / p.maxLife); // 0 -> 1 progress
          const scaleVal = 1.0 + scalePct * 6.8;
          p.mesh.scale.set(scaleVal, scaleVal, scaleVal);
          
          if (Array.isArray(p.mesh.material)) {
            // ignore
          } else if (p.mesh.material) {
            const mat = p.mesh.material as THREE.Material;
            mat.opacity = Math.max(0, p.life / p.maxLife);
          }
        } else if (p.type === 'dust') {
          // Slow rise & rapid expand dissipate
          p.velocity.multiplyScalar(0.95); // High friction
          p.mesh.scale.addScalar(0.9 * dt); // Plume expansion
          
          if (Array.isArray(p.mesh.material)) {
            // multiMat ignore
          } else if (p.mesh.material) {
            const mat = p.mesh.material as THREE.Material;
            mat.opacity = Math.max(0, p.life / p.maxLife);
          }
        }

        // Handle collection removal on expiration
        if (p.life <= 0) {
          scene.remove(p.mesh);
          p.mesh.geometry.dispose();
          if (Array.isArray(p.mesh.material)) {
            p.mesh.material.forEach(m => m.dispose());
          } else {
            p.mesh.material.dispose();
          }
          activeParticles.splice(pIdx, 1);
        }
      }

      // Render execution
      renderer.render(scene, camera);
    };

    tick();

    // CLEANUP PIPELINE ON COMPONENT DESTRUCTION Or GameState transitions
    return () => {
      cancelAnimationFrame(animationFrameId);
      resizeObserver.disconnect();
      canvasEl.removeEventListener('touchstart', onTouchStart);
      canvasEl.removeEventListener('touchmove', onTouchMove);
      canvasEl.removeEventListener('touchend', onTouchEnd);
      canvasEl.removeEventListener('touchcancel', onTouchEnd);
      canvasEl.removeEventListener('mousedown', onMouseDown);
      canvasEl.removeEventListener('click', onCanvasClick);
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      canvasEl.removeEventListener('wheel', onWheel);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      document.removeEventListener('pointerlockchange', onPointerLockChange);
      
      // Extensive geometry/material memory cleanup
      scene.traverse((obj) => {
        if (obj instanceof THREE.Mesh) {
          obj.geometry.dispose();
          if (Array.isArray(obj.material)) {
            obj.material.forEach(m => m.dispose());
          } else {
            obj.material.dispose();
          }
        }
      });
      renderer.dispose();
      engineRef.current = null;
    };
  }, [gameState]);

  // Handle visual effects outcomes display texts
  let parryText = "READY";
  let parryColorClass = "text-neutral-400";
  if (parryTimerActive) {
    parryText = "ACTIVE (110ms)";
    parryColorClass = "text-sky-400 font-bold animate-pulse";
  } else if (lastParryResult === 'SUCCESS') {
    parryText = "PARRY SUCCESS";
    parryColorClass = "text-yellow-400 font-extrabold tracking-widest drop-shadow-[0_0_12px_rgba(251,191,36,0.6)]";
  } else if (lastParryResult === 'FAILED') {
    parryText = "FAILED / DAMAGED";
    parryColorClass = "text-red-500 font-bold";
  }

  return (
    <div className="w-screen h-screen relative bg-obsidian text-carrara overflow-hidden font-sans select-none">
      
      {/* 1. THE MAIN MENU OVERLAY: OBSIDIAN BLACK & CARRARA WHITE MARBLE WITH GOLD ASPECT */}
      <AnimatePresence>
        {gameState === GameState.MENU && (
          <motion.div 
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="absolute inset-0 z-50 flex flex-col items-center justify-center bg-obsidian/95"
            style={{
              backgroundImage: 'radial-gradient(circle at center, #111111 0%, #050505 100%)'
            }}
          >
            {/* Elegant Golden Cross Outline framing the container */}
            <div className="absolute inset-12 border border-gold/15 pointer-events-none flex items-center justify-center">
              <div className="absolute w-[1px] h-full bg-gradient-to-b from-transparent via-gold/20 to-transparent"></div>
              <div className="absolute h-[1px] w-full bg-gradient-to-r from-transparent via-gold/20 to-transparent"></div>
            </div>

            {/* Central White Carrara Marble styled presentation box with pure obsidian background */}
            <div className="relative max-w-lg w-full p-10 md:p-14 mx-4 bg-obsidian border border-gold/30 shadow-[0_15px_60px_rgba(0,0,0,0.95)] text-center">
              
              {/* Minimalist Golden Cross Accent Emblem */}
              <div className="absolute top-0 left-1/2 -translate-x-1/2 -translate-y-1/2 w-8 h-8 bg-obsidian border border-gold/40 flex items-center justify-center select-none text-gold font-light">
                <div className="relative w-4 h-4">
                  <div className="absolute top-0 bottom-0 left-1.5 right-1.5 border-l border-r border-gold/40"></div>
                  <div className="absolute top-1.5 bottom-1.5 left-0 right-0 border-t border-b border-gold/40"></div>
                  <div className="absolute top-0 bottom-0 left-1/2 w-[1px] bg-gold -translate-x-1/2"></div>
                  <div className="absolute left-0 right-0 top-1/2 h-[1px] bg-gold -translate-y-1/2"></div>
                </div>
              </div>

              {/* Minimalist Wing/Shield Emblem placeholder matching the Carrara Marble aspect */}
              <div className="mb-6 flex justify-center items-center">
                <div className="w-12 h-12 flex items-center justify-center rounded-none border border-gold/25 bg-obsidian/85 shadow-[0_0_15px_rgba(212,175,55,0.15)]">
                  <Shield className="w-5 h-5 text-gold/80" />
                </div>
              </div>

              <h1 className="text-4xl md:text-5xl font-serif font-light italic tracking-[0.25em] text-carrara uppercase drop-shadow-[0_4px_10px_rgba(0,0,0,0.6)]">
                Dreamchess
              </h1>
              <p className="mt-3 text-[10px] md:text-xs tracking-[0.35em] text-gold uppercase font-sans font-medium">
                Pawn Knight Arena
              </p>

              <div className="my-8 h-[1px] w-full bg-gradient-to-r from-transparent via-gold/30 to-transparent"></div>

              {/* Action Buttons following structural var(--carrara) and var(--gold) button definitions */}
              <div className="flex flex-col gap-4 max-w-xs mx-auto">
                <button
                  id="btn-enter-combat-test"
                  onClick={enterCombat}
                  className="group relative px-6 py-4 bg-transparent border border-carrara text-carrara hover:bg-carrara hover:text-obsidian font-serif italic font-medium uppercase tracking-[0.25em] text-xs transition-all duration-300 active:scale-95 cursor-pointer flex items-center justify-center gap-2"
                >
                  <Swords className="w-4 h-4 text-gold group-hover:text-obsidian transition-colors" />
                  Enter Divine Arena
                </button>

                <button
                  id="btn-controls"
                  onClick={() => setShowControlsModal(true)}
                  className="px-6 py-3.5 bg-transparent border border-gold/30 text-gold hover:bg-gold hover:text-obsidian font-serif italic text-xs font-medium uppercase tracking-[0.25em] transition-all duration-300 active:scale-95 cursor-pointer flex items-center justify-center gap-2"
                >
                  <HelpCircle className="w-4 h-4" />
                  Controls Guide
                </button>
              </div>

              {/* Minimalist Settings Toggles */}
              <div className="mt-8 flex justify-center gap-6 text-[9px] tracking-widest uppercase font-mono text-neutral-400">
                <button 
                  onClick={() => setSoundEnabled(!soundEnabled)}
                  className="hover:text-gold transition-colors cursor-pointer flex items-center gap-1.5"
                >
                  Sound: <span className={soundEnabled ? "text-cyan-400" : "text-neutral-500"}>{soundEnabled ? "ON" : "OFF"}</span>
                </button>
                <button 
                  onClick={() => setMobileControlsEnabled(!mobileControlsEnabled)}
                  className="hover:text-gold transition-colors cursor-pointer flex items-center gap-1.5"
                >
                  Touch Controls: <span className={mobileControlsEnabled ? "text-cyan-400" : "text-neutral-500"}>{mobileControlsEnabled ? "ON" : "OFF"}</span>
                </button>
              </div>

              <div className="mt-10 font-mono text-[9px] tracking-[0.2em] text-carrara/30 uppercase">
                Protagonist Code: Zefiro (Pawn-Knight) • Version 1.0.4
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* CONTROLS MODAL OVERLAY */}
      <AnimatePresence>
        {showControlsModal && (
          <motion.div 
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="absolute inset-0 z-50 flex items-center justify-center p-4 bg-obsidian/90 backdrop-blur-md"
          >
            <div className="relative max-w-md w-full p-8 md:p-10 bg-obsidian border border-gold/40 text-carrara transition-all rounded-none shadow-[0_15px_40px_rgba(0,0,0,0.9)]">
              <button 
                onClick={() => setShowControlsModal(false)}
                className="absolute top-5 right-5 text-carrara/65 hover:text-gold transition-colors cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>

              <h3 className="text-xl font-serif font-light italic text-carrara tracking-[0.15em] uppercase flex items-center gap-2.5">
                <CheckCircle className="w-5 h-5 text-gold" />
                Tactical Core Controls
              </h3>
              <p className="mt-1 text-[10px] font-sans text-gold/70 uppercase tracking-widest">Master the timing mechanics of Stonemachia</p>

              <div className="my-6 h-[1px] bg-gold/20"></div>

              <div className="space-y-4 text-sm">
                <div className="flex justify-between items-center py-2.5 border-b border-gold/10">
                  <span className="font-sans text-[10px] tracking-wider uppercase text-gold/75">Movement</span>
                  <span className="text-carrara font-serif italic text-xs font-medium">Arrows / WASD keys</span>
                </div>
                <div className="flex justify-between items-center py-2.5 border-b border-gold/10">
                  <span className="font-sans text-[10px] tracking-wider uppercase text-gold/75">3-Hit Combo Slash</span>
                  <kbd className="px-2 py-0.5 bg-gold/15 border border-gold/30 text-gold font-mono font-bold text-xxs">X key</kbd>
                </div>
                <div className="flex justify-between items-center py-2.5 border-b border-gold/10">
                  <span className="font-sans text-[10px] tracking-wider uppercase text-gold/75">Dash Rolling Roll</span>
                  <kbd className="px-2 py-0.5 bg-carrara/10 border border-carrara/30 text-carrara font-mono font-bold text-xxs">Z key</kbd>
                </div>
                <div className="flex justify-between items-center py-2.5 border-b border-gold/10">
                  <span className="font-sans text-[10px] tracking-wider uppercase text-gold/75">Jump Leap</span>
                  <kbd className="px-2 py-0.5 bg-carrara/10 border border-carrara/30 text-carrara font-mono font-bold text-xxs">SPACEBAR</kbd>
                </div>
                <div className="flex justify-between items-center py-2.5 border-b border-gold/10">
                  <span className="font-sans text-[10px] tracking-wider uppercase text-blue">Shield Parry (110ms)</span>
                  <kbd className="px-2.5 py-1 bg-blue/10 border border-blue/30 text-blue font-mono font-bold text-xxs">LEFT SHIFT</kbd>
                </div>
                <div className="flex justify-between items-center py-2.5">
                  <span className="font-sans text-[10px] tracking-wider uppercase text-gold/75">Camera Orbit</span>
                  <span className="text-carrara font-serif italic text-xs font-light">Left Click & Drag</span>
                </div>
              </div>

              <button
                onClick={() => setShowControlsModal(false)}
                className="mt-8 w-full py-3.5 bg-transparent border border-carrara text-carrara hover:bg-carrara hover:text-obsidian font-serif italic font-medium uppercase text-xs tracking-[0.2em] transition-all duration-300 cursor-pointer"
              >
                Acknowledge
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* 2. MAIN 3D TEST ARENA INTERFACE */}
      {gameState === GameState.ARENA && (
        <div ref={containerRef} className="w-full h-full relative flex flex-col justify-between animate-fade-in">
          
          {/* Active Canvas Root */}
          <canvas ref={canvasRef} className="absolute inset-0 w-full h-full touch-none z-0" />

          {/* Minimalist ambient location status indicator */}
          <div className="absolute top-8 left-1/2 -translate-x-1/2 z-10 pointer-events-none select-none text-center">
            <p className="font-sans tracking-[0.35em] text-[10px] text-neutral-300 uppercase drop-shadow-[0_2px_4px_rgba(0,0,0,0.8)]">
              Abandoned Buildings
            </p>
          </div>



          {/* MINIMALIST MOBILE TOUCH CONTROLS */}
          {mobileControlsEnabled && (
            <div className="absolute inset-0 z-20 pointer-events-none select-none flex flex-col justify-between">
              
              {/* Top-right floating Pause Button for mobile users */}
              <div className="absolute top-6 right-6 pointer-events-auto">
                <button
                  onClick={togglePause}
                  className="w-10 h-10 border border-carrara/20 bg-obsidian/45 text-carrara hover:text-gold hover:border-gold/40 flex items-center justify-center transition-all cursor-pointer backdrop-blur-xs active:scale-95"
                >
                  <Pause className="w-4 h-4 text-neutral-300" />
                </button>
              </div>

              {/* Bottom Touch controls row */}
              <div className="absolute bottom-6 inset-x-6 flex justify-between items-end">
                
                {/* 1. MINIMALIST JOYSTICK AREA (Bottom Left) */}
                <div className="pointer-events-auto relative w-32 h-32 border border-carrara/10 bg-obsidian/20 rounded-full flex items-center justify-center backdrop-blur-xs">
                  {/* Outer crosshairs */}
                  <div className="absolute w-[1.5px] h-full bg-carrara/5"></div>
                  <div className="absolute h-[1.5px] w-full bg-carrara/5"></div>
                  
                  {/* Interactive touch area */}
                  <div 
                    className="absolute inset-0 rounded-full touch-none cursor-pointer"
                    onTouchStart={handleJoystickTouch}
                    onTouchMove={handleJoystickTouch}
                    onTouchEnd={resetJoystickTouch}
                    onTouchCancel={resetJoystickTouch}
                  />

                  {/* Dynamic Stick Knob */}
                  <div 
                    className="w-10 h-10 border border-cyan-400 bg-obsidian/90 rounded-full flex items-center justify-center shadow-[0_0_12px_rgba(34,211,238,0.4)] pointer-events-none transition-transform duration-75"
                    style={{
                      transform: `translate(${joystickKnob.x}px, ${joystickKnob.y}px)`
                    }}
                  >
                    <div className="w-2.5 h-2.5 bg-cyan-400 rounded-full animate-pulse"></div>
                  </div>
                </div>

                {/* 2. MINIMALIST TACTICAL BUTTONS (Bottom Right) */}
                <div className="pointer-events-auto flex flex-col gap-3 items-end">
                  
                  {/* Top sub-row: Jump and Roll */}
                  <div className="flex gap-3">
                    <button
                      onTouchStart={(e) => { 
                        e.preventDefault(); 
                        if (engineRef.current && engineRef.current.triggerDashRoll) {
                          engineRef.current.triggerDashRoll();
                        }
                      }}
                      className="w-12 h-12 border border-carrara/30 bg-obsidian/60 text-carrara hover:bg-carrara hover:text-obsidian rounded-full font-serif font-medium italic text-[10px] tracking-[0.1em] flex items-center justify-center transition-all cursor-pointer backdrop-blur-xs active:scale-90"
                    >
                      ROLL
                    </button>
                    <button
                      onTouchStart={(e) => { 
                        e.preventDefault(); 
                        if (engineRef.current && engineRef.current.triggerJump) {
                          engineRef.current.triggerJump();
                        }
                      }}
                      className="w-12 h-12 border border-carrara/30 bg-obsidian/60 text-carrara hover:bg-carrara hover:text-obsidian rounded-full font-serif font-medium italic text-[10px] tracking-[0.1em] flex items-center justify-center transition-all cursor-pointer backdrop-blur-xs active:scale-90"
                    >
                      JUMP
                    </button>
                  </div>

                  {/* Main combat row: Attack and Parry */}
                  <div className="flex gap-4">
                    {/* Parry - Highly visual blue theme */}
                    <button
                      onTouchStart={(e) => { 
                        e.preventDefault(); 
                        if (engineRef.current && engineRef.current.triggerParry) {
                          engineRef.current.triggerParry();
                        }
                      }}
                      className="w-15 h-15 border-2 border-cyan-500/50 bg-cyan-950/20 text-cyan-400 rounded-full font-serif font-bold italic text-xxs tracking-[0.15em] flex items-center justify-center transition-all cursor-pointer backdrop-blur-xs shadow-[0_0_15px_rgba(34,211,238,0.25)] active:scale-90"
                    >
                      PARRY
                    </button>
                    {/* Attack - Highly visual gold theme */}
                    <button
                      onTouchStart={(e) => { 
                        e.preventDefault(); 
                        if (engineRef.current && engineRef.current.triggerSlashAttack) {
                          engineRef.current.triggerSlashAttack();
                        }
                      }}
                      className="w-16 h-16 border-2 border-gold/50 bg-gold/10 text-gold rounded-full font-serif font-bold italic text-xs tracking-[0.2em] flex items-center justify-center transition-all cursor-pointer backdrop-blur-xs shadow-[0_0_18px_rgba(212,175,55,0.3)] active:scale-90"
                    >
                      SWING
                    </button>
                  </div>

                </div>

              </div>
            </div>
          )}



          {/* BOTTOM LEFT SINGLE GLOWING LIQUID RHOMBUS STATUS HUD */}
          <div className={`absolute left-10 z-10 pointer-events-none flex flex-col items-center select-none transition-all duration-500 ${mobileControlsEnabled ? 'bottom-44' : 'bottom-10'}`}>
            <svg width="86" height="86" viewBox="0 0 100 100" className="drop-shadow-[0_0_15px_rgba(34,211,238,0.7)]">
              <defs>
                <clipPath id="rhombus-clip">
                  <polygon points="50,4 96,50 50,96 4,50" />
                </clipPath>
                <linearGradient id="cyan-liquid-grad" x1="0%" y1="100%" x2="0%" y2="0%">
                  <stop offset="0%" stopColor="#0891b2" stopOpacity="0.85" />
                  <stop offset="100%" stopColor="#22d3ee" stopOpacity="0.95" />
                </linearGradient>
              </defs>

              {/* Background translucent plate */}
              <polygon 
                points="50,4 96,50 50,96 4,50" 
                fill="rgba(8, 145, 178, 0.08)" 
                stroke="none"
              />

              {/* Clip-pathed rising liquid flow */}
              <g clipPath="url(#rhombus-clip)">
                <rect
                  x="0"
                  y={96 - (playerHealth / 100) * 92}
                  width="100"
                  height="100"
                  fill="url(#cyan-liquid-grad)"
                  className="transition-all duration-300 ease-out"
                />
                
                {/* Surface level line indicator */}
                <line
                  x1="0"
                  y1={96 - (playerHealth / 100) * 92}
                  x2="100"
                  y2={96 - (playerHealth / 100) * 92}
                  stroke="#ffffff"
                  strokeWidth="1.8"
                  strokeOpacity="0.85"
                  className="transition-all duration-300 ease-out"
                />
              </g>

              {/* Outer standing rhombus glowing outline border */}
              <polygon 
                points="50,4 96,50 50,96 4,50" 
                fill="none" 
                stroke="#22d3ee" 
                strokeWidth="2.5" 
                className="transition-all duration-300"
              />

              {/* Elegant interior dashed design ring */}
              <polygon 
                points="50,14 86,50 50,86 14,50" 
                fill="none" 
                stroke="#22d3ee" 
                strokeWidth="0.8" 
                strokeDasharray="2 3"
                strokeOpacity="0.4"
              />

              {/* Tiny central diagnostic status indicator dot */}
              <circle cx="50" cy="50" r="1.5" fill="#ffffff" opacity="0.6" />
            </svg>
            
            {/* Minimalist percentage subtext for clear tactical feedback */}
            <div className="text-center mt-2 font-mono text-[9px] text-cyan-300 tracking-[0.2em] font-medium drop-shadow-[0_1.5px_6px_rgba(0,0,0,0.9)]">
              {playerHealth}%
            </div>
          </div>



          {/* CORNER CONTROL LEGEND OVERLAY (QUIET HUD) */}
          <div className="absolute bottom-4 right-6 z-10 pointer-events-none text-right hidden md:block">
            <span className="text-[9px] text-carrara/45 tracking-[0.15em] font-sans uppercase">
              Move Mouse to Look (Locked) • WASD to Walk • SPACE to Leap • Z to Roll • X to Attack • SHIFT to Parry
            </span>
          </div>

          {/* DEFEATED / GAME OVER FULL SCREEN SOULSLIKE OVERLAY */}
          <AnimatePresence>
            {playerHealth <= 0 && (
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.8 }}
                className="absolute inset-0 z-40 bg-zinc-950/95 flex flex-col justify-center items-center backdrop-blur-sm pointer-events-auto"
              >
                <motion.h2
                  initial={{ letterSpacing: '0.1em', scale: 0.9 }}
                  animate={{ letterSpacing: '0.35em', scale: 1.0 }}
                  transition={{ duration: 1.2, ease: "easeOut" }}
                  className="text-red-600 font-serif font-semibold italic text-4xl md:text-5xl uppercase tracking-[0.35em] drop-shadow-[0_0_20px_rgba(220,38,38,0.3)] mb-8 animate-pulse text-center"
                >
                  YOU DIED
                </motion.h2>
                <div className="flex gap-4">
                  <button
                    onClick={enterCombat}
                    className="px-6 py-3 bg-transparent border border-carrara text-carrara hover:bg-carrara hover:text-obsidian font-serif italic text-xs tracking-[0.2em] uppercase transition-all duration-300 cursor-pointer"
                  >
                    Try Again
                  </button>
                  <button
                    onClick={() => changeGameState(GameState.MENU)}
                    className="px-6 py-3 bg-transparent border border-red-900/55 hover:border-red-500 text-red-400 hover:text-white font-serif italic text-xs tracking-[0.2em] uppercase transition-all duration-300 cursor-pointer"
                  >
                    Return to Menu
                  </button>
                </div>
              </motion.div>
            )}
          </AnimatePresence>



          {/* PAUSE MENU EMBEDDED MODAL OVERLAY */}
          <AnimatePresence>
            {isPaused && (
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                className="absolute inset-0 z-40 bg-obsidian/75 backdrop-blur-md flex flex-col justify-center items-center pointer-events-auto"
              >
                <div className="relative border border-cyan-400/30 bg-obsidian/95 p-12 text-center max-w-sm w-full mx-4 shadow-2xl">
                  {/* Small Rombus Accents */}
                  <div className="absolute top-0 left-1/2 -translate-x-1/2 -translate-y-1/2 w-6 h-6 rotate-45 bg-obsidian border border-cyan-300 flex items-center justify-center">
                    <div className="w-1.5 h-1.5 bg-cyan-400 shadow-[0_0_6px_#00ffff]" />
                  </div>

                  <h2 className="text-3xl font-serif font-light text-carrara uppercase tracking-[0.25em] mb-1">
                    PAUSED
                  </h2>
                  <p className="text-[9px] tracking-widest text-cyan-400 uppercase font-serif mb-8 font-semibold">
                    Dreamchess
                  </p>

                  <div className="h-[1px] w-full bg-gradient-to-r from-transparent via-cyan-400/30 to-transparent my-6" />

                  <div className="flex flex-col gap-4">
                    <button
                      onClick={togglePause}
                      className="px-6 py-3 bg-cyan-400/10 border border-cyan-400 text-cyan-400 hover:bg-cyan-400 hover:text-obsidian font-serif italic text-xs tracking-[0.2em] uppercase transition-all duration-300 cursor-pointer shadow-[0_0_10px_rgba(0,255,255,0.15)]"
                    >
                      Keep Running (P)
                    </button>

                    <button
                      onClick={enterCombat}
                      className="px-6 py-3 bg-transparent border border-carrara/45 text-carrara hover:border-carrara hover:bg-carrara hover:text-obsidian font-serif italic text-xs tracking-[0.2em] uppercase transition-all duration-300 cursor-pointer"
                    >
                      Restart Battle
                    </button>

                    <button
                      onClick={() => changeGameState(GameState.MENU)}
                      className="px-6 py-3 bg-transparent border border-gold/30 text-gold hover:border-gold hover:bg-gold hover:text-obsidian font-serif italic text-xs tracking-[0.2em] uppercase transition-all duration-300 cursor-pointer"
                    >
                      Exit to Menu
                    </button>
                  </div>

                  {/* Minimalist Settings Toggles */}
                  <div className="mt-8 flex justify-center gap-6 text-[9px] tracking-widest uppercase font-mono text-neutral-400">
                    <button 
                      onClick={() => setSoundEnabled(!soundEnabled)}
                      className="hover:text-cyan-300 transition-colors cursor-pointer"
                    >
                      Sound: <span className={soundEnabled ? "text-cyan-400" : "text-neutral-500"}>{soundEnabled ? "ON" : "OFF"}</span>
                    </button>
                    <button 
                      onClick={() => setMobileControlsEnabled(!mobileControlsEnabled)}
                      className="hover:text-cyan-300 transition-colors cursor-pointer"
                    >
                      Touch Controls: <span className={mobileControlsEnabled ? "text-cyan-400" : "text-neutral-500"}>{mobileControlsEnabled ? "ON" : "OFF"}</span>
                    </button>
                  </div>
                </div>
              </motion.div>
            )}
          </AnimatePresence>

        </div>
      )}

    </div>
  );
}

