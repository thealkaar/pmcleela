import React, { useState, useEffect, useRef } from 'react';
import {
  StyleSheet,
  Text,
  View,
  Animated,
  Dimensions,
  FlatList,
  ScrollView,
  TouchableOpacity,
  Modal,
  TextInput,
  ActivityIndicator,
  Share,
  Alert,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  AppState
} from 'react-native';
import { useVideoPlayer, VideoView } from 'expo-video';
import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import { File, UploadType } from 'expo-file-system';
import { Ionicons } from '@expo/vector-icons';
import io from 'socket.io-client';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import BackgroundReelUpload from '../../modules/background-reel-upload/src';
import AudioTrackSelector from '../components/AudioTrackSelector';
import VideoSlideTrimmer from '../components/VideoSlideTrimmer';
import { getBaseUrl, REEL_SHARE_BASE_URL } from '../config';

const formatYearShort = (val) => {
  if (!val) return '1st';
  const str = String(val).toLowerCase();
  if (str.includes('1')) return '1st';
  if (str.includes('2')) return '2nd';
  if (str.includes('3')) return '3rd';
  if (str.includes('4')) return '4th';
  return val;
};

const { width: SCREEN_WIDTH, height: SCREEN_HEIGHT } = Dimensions.get('window');
const REEL_HEIGHT = SCREEN_HEIGHT - 65;
const MAX_REEL_DURATION_SECONDS = 40;
const MAX_REEL_AUDIO_SIZE_BYTES = 25 * 1024 * 1024;
const REEL_FETCH_MAX_WAIT_MS = 60 * 1000;
const REEL_FETCH_TIMEOUT_MS = 8 * 1000;
const REEL_FETCH_RETRY_DELAY_MS = 2 * 1000;

function getReelDayStart(reel) {
  const createdAt = new Date(reel.createdAt);
  return Number.isNaN(createdAt.getTime())
    ? 0
    : new Date(createdAt.getFullYear(), createdAt.getMonth(), createdAt.getDate()).getTime();
}

function shuffleReelsByDay(reels, shuffleSeed, previousReels = [], forceDifferentOrder = false) {
  const seenIds = new Set();
  const reelsByDay = new Map();
  const previousIdsByDay = new Map();

  for (const reel of reels) {
    if (reel?.id == null || seenIds.has(String(reel.id))) continue;
    seenIds.add(String(reel.id));

    const dayStart = getReelDayStart(reel);
    const dayReels = reelsByDay.get(dayStart) || [];
    dayReels.push(reel);
    reelsByDay.set(dayStart, dayReels);
  }

  for (const reel of previousReels) {
    const dayStart = getReelDayStart(reel);
    const dayIds = previousIdsByDay.get(dayStart) || [];
    dayIds.push(String(reel.id));
    previousIdsByDay.set(dayStart, dayIds);
  }

  return Array.from(reelsByDay.entries())
    .sort(([dayA], [dayB]) => dayB - dayA)
    .flatMap(([dayStart, dayReels]) => {
      const shuffledReels = dayReels
        .map((reel) => {
          let sortKey = 2166136261;
          const seed = `${reel.id}:${dayStart}:${shuffleSeed}`;
          for (let index = 0; index < seed.length; index += 1) {
            sortKey = Math.imul(sortKey ^ seed.charCodeAt(index), 16777619);
          }
          return { reel, sortKey: sortKey >>> 0 };
        })
        .sort((a, b) => a.sortKey - b.sortKey || String(a.reel.id).localeCompare(String(b.reel.id)))
        .map(({ reel }) => reel);

      if (forceDifferentOrder && shuffledReels.length > 1) {
        const previousIds = previousIdsByDay.get(dayStart) || [];
        const hasSameIds = previousIds.length === shuffledReels.length &&
          shuffledReels.every((reel) => previousIds.includes(String(reel.id)));
        const hasSameOrder = hasSameIds &&
          shuffledReels.every((reel, index) => String(reel.id) === previousIds[index]);
        if (hasSameOrder) shuffledReels.push(shuffledReels.shift());
      }

      return shuffledReels;
    });
}

function formatCommentAge(createdAt, now = Date.now()) {
  const timestamp = new Date(createdAt).getTime();
  if (!Number.isFinite(timestamp)) return 'Time unavailable';
  const elapsedMs = Math.max(0, now - timestamp);
  const elapsedMinutes = Math.floor(elapsedMs / 60000);
  if (elapsedMinutes < 1) return 'Just now';
  if (elapsedMinutes < 60) return `${elapsedMinutes} min ago`;

  const elapsedHours = Math.floor(elapsedMinutes / 60);
  if (elapsedHours < 24) return `${elapsedHours} hr ago`;

  const elapsedDays = Math.floor(elapsedHours / 24);
  if (elapsedDays < 30) return `${elapsedDays} day${elapsedDays === 1 ? '' : 's'} ago`;

  const elapsedMonths = Math.floor(elapsedDays / 30);
  if (elapsedMonths < 12) return `${elapsedMonths} mo ago`;

  const elapsedYears = Math.floor(elapsedDays / 365);
  return `${elapsedYears} yr ago`;
}

// Fullscreen WhatsApp-Style Slide & Trim Story Editor Component
function VideoStoryEditor({
  videoUri,
  currentUser,
  uploading,
  uploadProgress,
  onClose,
  onPublish,
  onEnsureVisible
}) {
  const [trimStart, setTrimStart] = useState(0);
  const [trimEnd, setTrimEnd] = useState(0);
  const [totalDuration, setTotalDuration] = useState(0);
  const [audioMode, setAudioMode] = useState('original');
  const [cropMode, setCropMode] = useState('9:16');
  const [caption, setCaption] = useState('');
  const [selectedAudio, setSelectedAudio] = useState(null);
  const [selectedAudioDuration, setSelectedAudioDuration] = useState(0);
  const [selectedAudioStart, setSelectedAudioStart] = useState(0);
  const [audioLoadError, setAudioLoadError] = useState('');
  const [isPreviewingMix, setIsPreviewingMix] = useState(false);
  const [playbackTime, setPlaybackTime] = useState(0);
  const [videoLoadError, setVideoLoadError] = useState(null);
  const [isCaptionKeyboardVisible, setIsCaptionKeyboardVisible] = useState(false);
  const durationInitialized = useRef(false);

  useEffect(() => {
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const showSubscription = Keyboard.addListener(showEvent, () => setIsCaptionKeyboardVisible(true));
    const hideSubscription = Keyboard.addListener(hideEvent, () => setIsCaptionKeyboardVisible(false));

    return () => {
      showSubscription.remove();
      hideSubscription.remove();
    };
  }, []);

  const player = useVideoPlayer(videoUri, (p) => {
    p.loop = true;
    p.muted = audioMode === 'music' || audioMode === 'muted';
  });
  const audioPlayer = useVideoPlayer(selectedAudio?.uri || null, (p) => {
    p.loop = false;
  });

  useEffect(() => {
    setSelectedAudioDuration(0);
    setSelectedAudioStart(0);
    setAudioLoadError('');
    setIsPreviewingMix(false);
    if (!selectedAudio) return undefined;

    const setDuration = (duration) => {
      if (!Number.isFinite(duration) || duration <= 0) return;
      setSelectedAudioDuration(duration);
      setAudioLoadError('');
    };
    const sourceSubscription = audioPlayer.addListener('sourceLoad', ({ duration }) => {
      setDuration(duration);
    });
    const statusSubscription = audioPlayer.addListener('statusChange', ({ status, error }) => {
      if (status === 'readyToPlay') setDuration(Number(audioPlayer.duration));
      if (status === 'error') {
        setAudioLoadError(error?.message || 'The selected music could not be opened.');
      }
    });
    if (audioPlayer.status === 'readyToPlay') setDuration(Number(audioPlayer.duration));
    if (audioPlayer.status === 'error') setAudioLoadError('The selected music could not be opened.');
    return () => {
      sourceSubscription.remove();
      statusSubscription.remove();
    };
  }, [audioPlayer, selectedAudio]);

  useEffect(() => {
    if (!selectedAudio || selectedAudioDuration <= 0) return;
    const selectionDuration = Math.min(trimEnd - trimStart, selectedAudioDuration);
    const maxStart = Math.max(0, selectedAudioDuration - selectionDuration);
    setSelectedAudioStart((currentStart) => Math.min(currentStart, maxStart));
  }, [selectedAudio, selectedAudioDuration, trimEnd, trimStart]);

  useEffect(() => {
    if (uploading) {
      audioPlayer.pause();
      player.pause();
      setIsPreviewingMix(false);
    }
  }, [audioPlayer, player, uploading]);

  useEffect(() => {
    if (!player) return;

    const initializeDuration = (duration) => {
      if (durationInitialized.current || !Number.isFinite(duration) || duration <= 0) return;
      durationInitialized.current = true;
      setTotalDuration(duration);
      setTrimEnd(Math.min(MAX_REEL_DURATION_SECONDS, duration));
      setVideoLoadError(null);
      if (!uploading) player.play();
    };

    const sourceSubscription = player.addListener('sourceLoad', ({ duration }) => {
      initializeDuration(duration);
    });
    const statusSubscription = player.addListener('statusChange', ({ status, error }) => {
      if (status === 'error') {
        setVideoLoadError(error?.message || 'This video could not be opened. Please select another video.');
      } else if (status === 'readyToPlay') {
        initializeDuration(Number(player.duration));
      }
    });

    if (player.status === 'readyToPlay') {
      initializeDuration(Number(player.duration));
    } else if (player.status === 'error') {
      setVideoLoadError('This video could not be opened. Please select another video.');
    }

    const loadTimeout = setTimeout(() => {
      if (!durationInitialized.current) {
        setVideoLoadError('The video is taking too long to load. Please select another video or try a smaller clip.');
      }
    }, 30000);

    return () => {
      clearTimeout(loadTimeout);
      sourceSubscription.remove();
      statusSubscription.remove();
    };
  }, [player, videoUri, uploading]);

  useEffect(() => {
    if (!player || !durationInitialized.current) return;
    if (uploading) {
      player.pause();
    } else {
      player.play();
    }
  }, [player, uploading]);

  // Keep preview playback within the selected trim range.
  useEffect(() => {
    if (!player) return;
    const interval = setInterval(() => {
      if (uploading) return;
      try {
        if (trimEnd > trimStart && player.currentTime >= trimEnd) {
          player.currentTime = trimStart;
          player.play();
        } else if (player.currentTime < trimStart) {
          player.currentTime = trimStart;
        }
      } catch (e) {}
    }, 200);
    return () => clearInterval(interval);
  }, [player, trimStart, trimEnd, uploading]);

  useEffect(() => {
    if (!player || uploading) return undefined;
    const interval = setInterval(() => {
      const currentTime = Number(player.currentTime);
      if (Number.isFinite(currentTime)) setPlaybackTime(currentTime);
    }, 200);
    return () => clearInterval(interval);
  }, [player, uploading]);

  useEffect(() => {
    if (!player) return;
    player.muted = audioMode === 'music' || audioMode === 'muted';
    player.volume = audioMode === 'both' ? 0.25 : 1;
    if (audioMode === 'original' || audioMode === 'muted') {
      audioPlayer.pause();
      if (audioMode === 'muted') setIsPreviewingMix(false);
    } else if (isPreviewingMix) {
      audioPlayer.volume = 1;
      audioPlayer.currentTime = selectedAudioStart;
      audioPlayer.play();
    }
  }, [audioMode, audioPlayer, isPreviewingMix, player, selectedAudioStart]);

  useEffect(() => {
    if (!player || !isPreviewingMix) return undefined;
    const clipDuration = Math.max(0, trimEnd - trimStart);
    const musicDuration = Math.min(clipDuration, selectedAudioDuration);
    const interval = setInterval(() => {
      try {
        if (player.currentTime >= trimEnd) {
          player.currentTime = trimStart;
          player.play();
          if (audioMode === 'both' || audioMode === 'music') {
            audioPlayer.currentTime = selectedAudioStart;
            audioPlayer.play();
          }
        } else if (
          (audioMode === 'both' || audioMode === 'music') &&
          audioPlayer.currentTime >= selectedAudioStart + musicDuration
        ) {
          audioPlayer.currentTime = selectedAudioStart;
          audioPlayer.play();
        }
      } catch (error) {
        console.warn('[Reels] Could not keep the music preview in sync:', error.message);
      }
    }, 200);
    return () => clearInterval(interval);
  }, [
    audioMode,
    audioPlayer,
    isPreviewingMix,
    player,
    selectedAudioDuration,
    selectedAudioStart,
    trimEnd,
    trimStart
  ]);

  const handleSeekPreview = (timeSec) => {
    if (player) {
      try {
        player.currentTime = Math.max(0, Math.min(timeSec, totalDuration || timeSec));
        player.play();
      } catch (e) {}
    }
  };

  const handleTrimChange = (newStart, newEnd) => {
    const boundedStart = Math.max(0, Math.min(newStart, totalDuration));
    const boundedEnd = Math.max(
      boundedStart,
      Math.min(newEnd, totalDuration, boundedStart + MAX_REEL_DURATION_SECONDS)
    );
    setTrimStart(boundedStart);
    setTrimEnd(boundedEnd);
  };

  const handlePickAudio = async () => {
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: 'audio/*',
        copyToCacheDirectory: true,
        multiple: false
      });
      onEnsureVisible?.();
      if (result.canceled) return;

      const audio = result.assets?.[0];
      if (!audio) {
        Alert.alert('Could Not Select Music', 'Choose an audio file stored on your device.');
        return;
      }
      if (audio.size && audio.size > MAX_REEL_AUDIO_SIZE_BYTES) {
        Alert.alert('Music File Too Large', 'Choose an audio file smaller than 25 MB.');
        return;
      }
      if (audio.mimeType && !audio.mimeType.startsWith('audio/')) {
        Alert.alert('Unsupported File', 'Choose an audio file such as MP3, M4A, AAC, WAV, OGG, or FLAC.');
        return;
      }
      const audioLabel = audio.name || audio.uri || '';
      const audioExtensionMatch = /\.([a-z0-9]+)(?:[?#]|$)/i.exec(audioLabel);
      const allowedAudioExtensions = ['mp3', 'm4a', 'aac', 'wav', 'ogg', 'flac'];
      if (audioExtensionMatch && !allowedAudioExtensions.includes(audioExtensionMatch[1].toLowerCase())) {
        Alert.alert('Unsupported File', 'Choose an audio file such as MP3, M4A, AAC, WAV, OGG, or FLAC.');
        return;
      }
      setSelectedAudio(audio);
      setAudioMode('both');
    } catch (error) {
      onEnsureVisible?.();
      console.error('[Reels] Could not open the device music picker:', error);
      Alert.alert('Music Picker Error', 'Could not open music files. Please try again.');
    }
  };

  const toggleMixPreview = () => {
    if (!selectedAudio || !selectedAudioDuration || audioLoadError) {
      Alert.alert('Music not ready', audioLoadError || 'Wait for the selected music to finish loading.');
      return;
    }
    if (isPreviewingMix) {
      setIsPreviewingMix(false);
      audioPlayer.pause();
      player.pause();
      return;
    }
    try {
      player.currentTime = trimStart;
      audioPlayer.currentTime = selectedAudioStart;
      player.play();
      if (audioMode === 'both' || audioMode === 'music') audioPlayer.play();
      setIsPreviewingMix(true);
    } catch (error) {
      console.error('[Reels] Could not preview the music mix:', error);
      Alert.alert('Preview unavailable', 'Could not start music preview. Try selecting the music again.');
    }
  };

  const handleAudioTrackStartChange = (start) => {
    if (isPreviewingMix) {
      audioPlayer.pause();
      player.pause();
      setIsPreviewingMix(false);
    }
    setSelectedAudioStart(start);
  };

  const cycleCropMode = () => {
    if (cropMode === '9:16') setCropMode('1:1');
    else if (cropMode === '1:1') setCropMode('full');
    else setCropMode('9:16');
  };

  return (
    <KeyboardAvoidingView
      style={styles.storyEditorContainer}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      keyboardVerticalOffset={0}
    >
      {/* Background Video Preview */}
      {!uploading && (
        <View style={styles.storyVideoStage} pointerEvents="none">
          <VideoView
            style={[
              styles.storyVideoPreview,
              cropMode === '9:16' && styles.storyVideoPreviewPortrait,
              cropMode === '1:1' && styles.storyVideoPreviewSquare
            ]}
            player={player}
            allowsFullscreen={false}
            allowsPictureInPicture={false}
            contentFit={cropMode === 'full' ? 'contain' : 'cover'}
            nativeControls={false}
          />
        </View>
      )}

      {/* Top Navigation & Tools Bar */}
      <View style={styles.storyTopBar}>
        <TouchableOpacity
          style={styles.storyIconBtn}
          onPress={onClose}
          disabled={uploading}
          activeOpacity={0.8}
        >
          <Ionicons name="close" size={26} color="#ffffff" />
        </TouchableOpacity>

        <View style={styles.storyTopActions}>
          <TouchableOpacity style={styles.storyPillBtn} onPress={cycleCropMode} activeOpacity={0.8}>
            <Ionicons name="crop" size={15} color="#ffffff" style={{ marginRight: 4 }} />
            <Text style={styles.cropModeBadge}>
              {cropMode === '9:16' ? '9:16' : cropMode === '1:1' ? '1:1' : 'Full'}
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.storyIconBtn}
            onPress={handlePickAudio}
            activeOpacity={0.8}
            accessibilityRole="button"
            accessibilityLabel={selectedAudio ? 'Change reel music' : 'Add music to reel'}
          >
            <Ionicons name="musical-notes" size={20} color={selectedAudio ? '#f472b6' : '#ffffff'} />
          </TouchableOpacity>
        </View>
      </View>

      {/* WhatsApp-Style Slide & Trim Timeline Strip (Positioned Prominently at Top) */}
      <View style={styles.storyTrimmerPositioner}>
        {videoLoadError ? (
          <View style={styles.storyTrimmerLoading}>
            <Ionicons name="alert-circle-outline" size={18} color="#fca5a5" />
            <Text style={styles.storyTrimmerLoadingError} numberOfLines={2}>{videoLoadError}</Text>
          </View>
        ) : totalDuration > 0 ? (
          <VideoSlideTrimmer
            videoUri={videoUri}
            duration={totalDuration}
            maxDuration={MAX_REEL_DURATION_SECONDS}
            playbackTime={playbackTime}
            trimStart={trimStart}
            trimEnd={trimEnd}
            onTrimChange={handleTrimChange}
            onSeekPreview={handleSeekPreview}
            audioMode={audioMode}
            hasSelectedAudio={!!selectedAudio}
          />
        ) : (
          <View style={styles.storyTrimmerLoading}>
            <ActivityIndicator size="small" color="#ffffff" />
            <Text style={styles.storyTrimmerLoadingText}>Preparing video...</Text>
          </View>
        )}
      </View>

      {selectedAudio && (
        <View style={styles.audioEditorControls}>
          {selectedAudioDuration > 0 ? (
            <AudioTrackSelector
              duration={selectedAudioDuration}
              selectionDuration={Math.min(trimEnd - trimStart, selectedAudioDuration)}
              start={selectedAudioStart}
              onStartChange={handleAudioTrackStartChange}
            />
          ) : (
            <View style={styles.audioLoadingCard}>
              <ActivityIndicator size="small" color="#f472b6" />
              <Text style={styles.audioLoadingText}>
                {audioLoadError || 'Loading music duration…'}
              </Text>
            </View>
          )}
          <TouchableOpacity
            style={styles.mixPreviewButton}
            onPress={toggleMixPreview}
            disabled={!selectedAudioDuration || !!audioLoadError}
            accessibilityRole="button"
            accessibilityLabel={isPreviewingMix ? 'Stop music mix preview' : 'Preview music mix'}
          >
            <Ionicons
              name={isPreviewingMix ? 'stop-circle-outline' : 'play-circle-outline'}
              size={20}
              color="#fff"
            />
            <Text style={styles.mixPreviewButtonText}>
              {isPreviewingMix ? 'Stop preview' : 'Preview music mix'}
            </Text>
          </TouchableOpacity>
        </View>
      )}

      {/* Bottom Floating Caption & Send Bar */}
      <View
        style={[
          styles.storyBottomKeyboard,
          isCaptionKeyboardVisible && styles.storyCaptionKeyboardLift
        ]}
      >
        {/* User Persona & Audio Indicator */}
        <View style={styles.personaTagContainer}>
          <View style={styles.personaTagPill}>
            <Text style={styles.personaTagText}>
              {currentUser?.leelaUsername || 'Leela Student'} (You)
            </Text>
            {currentUser?.academicYear ? (
              <Text style={styles.storyYearTagText}> • {formatYearShort(currentUser.academicYear)}</Text>
            ) : null}
          </View>
          {selectedAudio && (
            <View style={styles.audioPillActive}>
              <Ionicons name="musical-note" size={11} color="#f472b6" />
              <Text style={styles.audioPillActiveText} numberOfLines={1}>{selectedAudio.name}</Text>
              <TouchableOpacity
                onPress={() => {
                  setIsPreviewingMix(false);
                  audioPlayer.pause();
                  setSelectedAudio(null);
                  setAudioMode('original');
                }}
                accessibilityRole="button"
                accessibilityLabel="Remove selected music"
                hitSlop={8}
              >
                <Ionicons name="close" size={14} color="#f472b6" />
              </TouchableOpacity>
            </View>
          )}
        </View>
        <View style={styles.audioModeRow}>
          {[
            { value: 'original', label: 'Original' },
            { value: 'music', label: 'Music' },
            { value: 'both', label: 'Both' },
            { value: 'muted', label: 'Mute' }
          ].map(option => (
            <TouchableOpacity
              key={option.value}
              style={[
                styles.audioModeButton,
                audioMode === option.value && styles.audioModeButtonSelected,
                !selectedAudio && (option.value === 'music' || option.value === 'both') &&
                  styles.audioModeButtonDisabled
              ]}
              onPress={() => setAudioMode(option.value)}
              disabled={!selectedAudio && (option.value === 'music' || option.value === 'both')}
              accessibilityRole="button"
              accessibilityState={{ selected: audioMode === option.value }}
            >
              <Text style={[
                styles.audioModeButtonText,
                audioMode === option.value && styles.audioModeButtonTextSelected
              ]}>
                {option.label}
              </Text>
            </TouchableOpacity>
          ))}
        </View>

        {/* WhatsApp-Style Rounded Dark Input Bar + Green Circular Send Button */}
        <View style={styles.storyBottomBar}>
          <View style={styles.captionInputPill}>
            <Ionicons name="image-outline" size={20} color="#94a3b8" style={{ marginRight: 8 }} />
            <TextInput
              style={styles.storyTextInput}
              placeholder="Add a caption..."
              placeholderTextColor="#94a3b8"
              value={caption}
              onChangeText={setCaption}
            />
          </View>

          <TouchableOpacity
            style={styles.whatsappSendBtn}
            onPress={() => onPublish({
              trimStart,
              trimEnd,
              caption,
              selectedAudio,
              audioStart: selectedAudioStart,
              cropMode,
              audioMode
            })}
            disabled={uploading || totalDuration <= 0 || trimEnd <= trimStart}
            activeOpacity={0.8}
          >
            <Ionicons name="send" size={20} color="#ffffff" style={{ marginLeft: 2 }} />
          </TouchableOpacity>
        </View>
      </View>
      {uploading && (
        <View style={styles.storyUploadOverlay}>
          <ActivityIndicator size="large" color="#f472b6" />
          <Text style={styles.storyUploadText}>
            {selectedAudio ? 'Preparing music and publishing reel…' : 'Publishing reel…'} {uploadProgress}%
          </Text>
        </View>
      )}
    </KeyboardAvoidingView>
  );
}

function ActiveReelVideo({ videoUrl, isMuted, isPaused, onVideoError }) {
  const isPausedRef = useRef(isPaused);
  const onVideoErrorRef = useRef(onVideoError);
  const isAppActiveRef = useRef(
    AppState.currentState !== 'background' && AppState.currentState !== 'inactive'
  );
  const errorReportedRef = useRef(false);

  useEffect(() => {
    isPausedRef.current = isPaused;
  }, [isPaused]);

  useEffect(() => {
    onVideoErrorRef.current = onVideoError;
  }, [onVideoError]);

  const player = useVideoPlayer(videoUrl, (videoPlayer) => {
    videoPlayer.loop = true;
    videoPlayer.muted = isMuted;
    if (isPaused || !isAppActiveRef.current) {
      videoPlayer.pause();
    } else {
      videoPlayer.play();
    }
  });

  useEffect(() => {
    const reportError = (error) => {
      if (errorReportedRef.current) return;
      errorReportedRef.current = true;
      console.warn('[Reels] Video playback failed:', error?.message || 'Playback error');
      onVideoErrorRef.current?.();
    };
    const subscription = player.addListener('statusChange', ({ status, error }) => {
      if (status === 'error') reportError(error);
    });
    if (player.status === 'error') reportError();
    return () => subscription.remove();
  }, [player]);

  useEffect(() => {
    player.muted = isMuted;
  }, [isMuted, player]);

  useEffect(() => {
    if (isPaused || !isAppActiveRef.current) {
      player.pause();
    } else {
      player.play();
    }
  }, [isPaused, player]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      const isActive = nextState === 'active';
      if (isActive === isAppActiveRef.current) return;
      isAppActiveRef.current = isActive;
      if (!isActive) {
        player.pause();
      } else if (!isPausedRef.current) {
        player.play();
      }
    });
    return () => subscription.remove();
  }, [player]);

  return (
    <VideoView
      style={StyleSheet.absoluteFill}
      player={player}
      allowsFullscreen={false}
      allowsPictureInPicture={false}
      contentFit="cover"
      nativeControls={false}
    />
  );
}

// Individual Reel Component
function ReelItem({
  item,
  isActive,
  isTabActive,
  isMuted,
  height = REEL_HEIGHT,
  onLike,
  onOpenComments,
  onShare,
  onReport,
  onVideoError,
  onViewed
}) {
  const [isPaused, setIsPaused] = useState(false);
  const playbackFeedback = useRef(new Animated.Value(0));

  useEffect(() => () => playbackFeedback.current.stopAnimation(), []);

  useEffect(() => {
    if (!isActive || !isTabActive) setIsPaused(false);
  }, [isActive, isTabActive]);

  useEffect(() => {
    if (!isActive || !isTabActive || !item.videoUrl || item.videoUnavailable) return;
    onViewed?.(item.id);
  }, [isActive, isTabActive, item.id, item.videoUrl, item.videoUnavailable, onViewed]);

  const togglePlayPause = () => {
    setIsPaused((paused) => !paused);
    playbackFeedback.current.stopAnimation();
    playbackFeedback.current.setValue(0);
    Animated.sequence([
      Animated.timing(playbackFeedback.current, {
        toValue: 1,
        duration: 160,
        useNativeDriver: true
      }),
      Animated.delay(750),
      Animated.timing(playbackFeedback.current, {
        toValue: 0,
        duration: 300,
        useNativeDriver: true
      })
    ]).start();
  };

  return (
    <View style={[styles.reelContainer, { height: height }]}>
      {isActive && isTabActive ? (
        item.videoUrl ? (
          <ActiveReelVideo
            key={item.videoVersion || item.videoUrl}
            videoUrl={item.videoUrl}
            isMuted={isMuted}
            isPaused={isPaused}
            onVideoError={() => onVideoError?.(item.id)}
          />
        ) : (
          <View style={[StyleSheet.absoluteFill, styles.videoUnavailableBox]}>
            <Ionicons name="videocam-off-outline" size={40} color="#f472b6" />
            <Text style={styles.videoUnavailableText}>
              {item.videoUnavailable ? 'Video temporarily unavailable' : 'Video unavailable'}
            </Text>
          </View>
        )
      ) : (
        <View style={[StyleSheet.absoluteFill, { backgroundColor: '#000000' }]} />
      )}

      {/* Tap anywhere on video to Play / Pause */}
      <TouchableOpacity
        style={StyleSheet.absoluteFill}
        activeOpacity={1}
        onPress={togglePlayPause}
      >
        <Animated.View
          pointerEvents="none"
          style={[
            styles.centerPlayOverlay,
            {
              top: Math.max(0, height / 2 - 41),
              opacity: playbackFeedback.current,
              transform: [{
                scale: playbackFeedback.current.interpolate({
                  inputRange: [0, 1],
                  outputRange: [0.82, 1]
                })
              }]
            }
          ]}
        >
            <View style={styles.playIconCircle}>
              <Ionicons
                name={isPaused ? 'play' : 'pause'}
                size={38}
                color="#ffffff"
                style={isPaused ? { marginLeft: 4 } : undefined}
              />
            </View>
        </Animated.View>
      </TouchableOpacity>

      {/* Bottom Creator Info & Caption */}
      <View style={styles.bottomOverlay} pointerEvents="box-none">
        <View style={styles.creatorInfo}>
          <View style={styles.creatorAvatarBox}>
            <Ionicons name="person" size={16} color="#ffffff" />
          </View>
          <View>
            <Text style={styles.creatorName}>{item.creatorName}</Text>
            <Text style={styles.creatorYearText}>
              {formatYearShort(item.creatorYear || item.academicYear)}
            </Text>
          </View>
        </View>

        <Text style={styles.caption} numberOfLines={3}>
          {item.caption}
        </Text>

        <View style={styles.soundPill}>
          <Ionicons name="musical-notes" size={13} color="#e9d5ff" />
          <Text style={styles.soundText} numberOfLines={1}>
            {item.audioTitle || 'Original Audio'}
          </Text>
        </View>
      </View>

      {/* Right Actions */}
      <View style={styles.sideActions} pointerEvents="box-none">
        <TouchableOpacity
          style={styles.actionItem}
          onPress={() => onLike(item.id)}
          activeOpacity={0.7}
        >
          <View style={[styles.actionIconCircle, item.isLiked && styles.likedActionCircle]}>
            <Ionicons
              name={item.isLiked ? 'heart' : 'heart-outline'}
              size={24}
              color={item.isLiked ? '#ef4444' : '#ffffff'}
            />
          </View>
          <Text style={styles.actionCount}>{item.likesCount || 0}</Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={styles.actionItem}
          onPress={() => onOpenComments(item)}
          activeOpacity={0.7}
        >
          <View style={styles.actionIconCircle}>
            <Ionicons name="chatbubble-ellipses-outline" size={22} color="#ffffff" />
          </View>
          <Text style={styles.actionCount}>{item.commentsCount || 0}</Text>
        </TouchableOpacity>

        <View
          style={styles.actionItem}
          accessibilityLabel={`${item.viewsCount || 0} ${item.viewsCount === 1 ? 'view' : 'views'}`}
        >
          <View style={styles.actionIconCircle}>
            <Ionicons name="eye-outline" size={22} color="#ffffff" />
          </View>
          <Text style={styles.actionCount}>{item.viewsCount || 0}</Text>
        </View>

        <TouchableOpacity
          style={styles.actionItem}
          onPress={() => onShare(item)}
          activeOpacity={0.7}
        >
          <View style={styles.actionIconCircle}>
            <Ionicons name="paper-plane-outline" size={21} color="#ffffff" />
          </View>
          <Text style={styles.actionCount}>Share</Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={styles.actionItem}
          onPress={() => onReport(item)}
          activeOpacity={0.7}
          accessibilityRole="button"
          accessibilityLabel="Report reel"
        >
          <View style={styles.actionIconCircle}>
            <Ionicons name="flag-outline" size={20} color="#ffffff" />
          </View>
          <Text style={styles.actionCount}>Report</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

async function uploadMediaFile(
  url,
  uri,
  { fields, authToken, onProgress, fieldName, mimeType, useBackgroundUploader = true }
) {
  const parameters = Object.fromEntries(
    Object.entries(fields)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key, value]) => [key, String(value)])
  );
  const headers = { Authorization: `Bearer ${authToken}` };

  if (Platform.OS === 'android' && BackgroundReelUpload && useBackgroundUploader) {
    let uploadId;
    try {
      uploadId = await BackgroundReelUpload.startUpload(url, uri, parameters, headers, fieldName);
    } catch (error) {
      console.error('[Reels] Could not start the Android upload service:', error);
      const uploadError = new Error(error?.message || 'The upload could not be started.');
      uploadError.code = 'UPLOAD_START_FAILED';
      throw uploadError;
    }

    return new Promise((resolve, reject) => {
      let polling = false;
      const startedAt = Date.now();
      const maxWaitMs = 10 * 60 * 1000;
      const poll = async () => {
        if (polling) return;
        polling = true;
        try {
          if (Date.now() - startedAt > maxWaitMs) {
            clearInterval(pollTimer);
            try {
              await BackgroundReelUpload.clearUploadState();
            } catch (clearError) {
              console.warn('[Reels] Could not clear timed-out upload state:', clearError);
            }
            const timeoutError = new Error('The upload took too long and was stopped. Check your connection, then try again.');
            timeoutError.code = 'UPLOAD_TIMEOUT';
            throw timeoutError;
          }
          const state = await BackgroundReelUpload.getUploadState();
          if (state.uploadId !== uploadId) return;
          onProgress(Math.max(0, Math.min(99, Number(state.progress) || 0)));
          if (state.status !== 'completed' && state.status !== 'failed') return;

          clearInterval(pollTimer);
          await BackgroundReelUpload.clearUploadState();
          if (state.status === 'failed') {
            const responseCode = Number(state.responseCode) || 0;
            let responseMessage = '';
            if (state.responseBody) {
              try {
                responseMessage = JSON.parse(state.responseBody).message || '';
              } catch (parseError) {
                console.warn('[Reels] The upload error response was not valid JSON:', parseError);
              }
            }
            const failureMessage = responseMessage || state.error || (
              responseCode ? `The server rejected the upload (HTTP ${responseCode}).` : 'The upload could not be completed.'
            );
            const uploadError = new Error(failureMessage);
            uploadError.statusCode = responseCode;
            uploadError.code = responseCode === 404
              ? url.includes('/api/reels/audio-upload')
                ? 'MUSIC_UPLOAD_ENDPOINT_NOT_FOUND'
                : 'UPLOAD_ROUTE_NOT_FOUND'
              : responseCode === 401
                ? 'UPLOAD_AUTH_REQUIRED'
                : 'UPLOAD_FAILED';
            throw uploadError;
          }

          let response;
          try {
            response = JSON.parse(state.responseBody);
          } catch {
            throw new Error('The server response could not be read.');
          }
          if (!response.success) {
            throw new Error(response.message || 'The server could not publish this reel.');
          }
          onProgress(100);
          resolve(response);
        } catch (error) {
          clearInterval(pollTimer);
          try {
            await BackgroundReelUpload.clearUploadState();
          } catch (clearError) {
            console.warn('[Reels] Could not clear upload state after failure:', clearError);
          }
          reject(error);
        } finally {
          polling = false;
        }
      };

      const pollTimer = setInterval(poll, 500);
      poll();
    });
  }

  const filename = uri.split(/[?#]/)[0].split('/').pop() || `reel_${Date.now()}.mp4`;
  const match = /\.(\w+)$/.exec(filename);
  const fileMimeType = mimeType || (
    fieldName === 'audio'
      ? 'audio/mpeg'
      : match
        ? `video/${match[1].toLowerCase()}`
        : 'video/mp4'
  );
  const task = new File(uri).createUploadTask(url, {
    httpMethod: 'POST',
    headers,
    uploadType: UploadType.MULTIPART,
    fieldName,
    mimeType: fileMimeType,
    parameters,
    sessionType: Platform.OS === 'android' ? 'foreground' : 'background',
    onProgress: ({ bytesSent, totalBytes }) => {
      if (totalBytes > 0) {
        onProgress(Math.min(99, Math.floor((bytesSent / totalBytes) * 100)));
      }
    }
  });

  try {
    const uploadPromise = task.uploadAsync();
    const result = await uploadPromise;
    let response;
    try {
      response = JSON.parse(result.body);
    } catch (error) {
      const uploadError = new Error('The server response could not be read.');
      uploadError.statusCode = result.status;
      uploadError.code = result.status === 404 && url.includes('/api/reels/audio-upload')
        ? 'MUSIC_UPLOAD_ENDPOINT_NOT_FOUND'
        : result.status === 404
          ? 'UPLOAD_ROUTE_NOT_FOUND'
          : 'UPLOAD_FAILED';
      throw uploadError;
    }
    if (result.status < 200 || result.status >= 300 || !response.success) {
      const uploadError = new Error(
        response.message || 'The upload could not be completed. Please try again.'
      );
      uploadError.statusCode = result.status;
      uploadError.code = result.status === 404 && url.includes('/api/reels/audio-upload')
        ? 'MUSIC_UPLOAD_ENDPOINT_NOT_FOUND'
        : result.status === 404
          ? 'UPLOAD_ROUTE_NOT_FOUND'
          : 'UPLOAD_FAILED';
      throw uploadError;
    }
    onProgress(100);
    return response;
  } catch (error) {
    if (error.code) throw error;
    console.error('[Reels] File upload failed:', error);
    const uploadError = new Error(error?.message || 'The upload was interrupted by a connection problem.');
    uploadError.code = 'UPLOAD_NETWORK_ERROR';
    throw uploadError;
  } finally {
    task.release();
  }
}

function getPublishErrorMessage(error) {
  if (error?.code === 'UPLOAD_AUTH_REQUIRED' || error?.statusCode === 401) {
    return 'Your sign-in has expired or is no longer valid. Sign in again, then retry publishing your reel.';
  }
  if (error?.code === 'MUSIC_UPLOAD_ENDPOINT_NOT_FOUND') {
    return 'Music uploads are not enabled on the server yet. Ask the administrator to update the server, then try again.';
  }
  if (error?.code === 'UPLOAD_ROUTE_NOT_FOUND') {
    return 'The reel upload service is not available on the server. Please contact the administrator.';
  }
  if (error?.statusCode) {
    return error.message;
  }
  if (error?.code === 'UPLOAD_START_FAILED') {
    return `Could not start the Android background uploader: ${error.message}`;
  }
  if (error?.code === 'UPLOAD_NETWORK_ERROR' && error.message) {
    return `The upload connection failed: ${error.message}`;
  }
  return 'The upload could not finish. Check your connection, then select your video and music again to retry.';
}

export default function LeelaReelsScreen({
  serverHost,
  currentUser,
  authToken,
  isTabActive = true,
  refreshSignal = 0,
  reelIdToOpen = null,
  commentIdToOpen = null,
  onReelOpened,
  onEnsureVisible
}) {
  const insets = useSafeAreaInsets();
  const [reels, setReels] = useState([]);
  const [activeReelIndex, setActiveReelIndex] = useState(0);
  const [isMuted, setIsMuted] = useState(false);
  const [loading, setLoading] = useState(true);
  const [reelsFetchFailed, setReelsFetchFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMoreReels, setLoadingMoreReels] = useState(false);
  const [hasMoreReels, setHasMoreReels] = useState(false);
  const [appendReelsFailed, setAppendReelsFailed] = useState(false);
  const [reelPageCursor, setReelPageCursor] = useState(null);
  const [reelHeight, setReelHeight] = useState(REEL_HEIGHT);
  const fetchRequestRef = useRef(null);
  const fetchGenerationRef = useRef(0);
  const reelsRef = useRef(reels);
  const activeReelIdRef = useRef(null);
  const shouldRestoreReelPositionRef = useRef(false);
  const feedShuffleSeedRef = useRef(Date.now());
  const reelOpenFetchRef = useRef(null);
  const openedCommentRequestRef = useRef(null);
  const videoErrorRefreshRef = useRef(new Map());
  const viewedReelIdsRef = useRef(new Set());
  const lastRefreshSignalRef = useRef(refreshSignal);

  const applyReels = (updater) => {
    const nextReels = typeof updater === 'function' ? updater(reelsRef.current) : updater;
    reelsRef.current = nextReels;
    setReels(nextReels);
  };

  const handleContainerLayout = (e) => {
    const { height } = e.nativeEvent.layout;
    if (height && Math.abs(height - reelHeight) > 1) {
      setReelHeight(height);
    }
  };

  // Comments modal state
  const [commentsModalVisible, setCommentsModalVisible] = useState(false);
  const [selectedReel, setSelectedReel] = useState(null);
  const selectedReelIdRef = useRef(null);
  const commentsRequestGenerationRef = useRef(0);
  const loadingCommentsRef = useRef(false);
  const loadingRepliesRef = useRef({});
  const commentPostingRef = useRef(false);
  const reportSubmittingRef = useRef(false);
  const [reelToReport, setReelToReport] = useState(null);
  const [reportSubmitting, setReportSubmitting] = useState(false);
  const [commentText, setCommentText] = useState('');
  const [commentPosting, setCommentPosting] = useState(false);
  const [commentItems, setCommentItems] = useState([]);
  const [commentPageCursor, setCommentPageCursor] = useState(null);
  const [hasMoreComments, setHasMoreComments] = useState(false);
  const [loadingComments, setLoadingComments] = useState(false);
  const [commentLoadError, setCommentLoadError] = useState('');
  const commentsListRef = useRef(null);
  const [replyingTo, setReplyingTo] = useState(null);
  const [expandedComments, setExpandedComments] = useState({});
  const expandedCommentsRef = useRef(expandedComments);
  useEffect(() => {
    expandedCommentsRef.current = expandedComments;
  }, [expandedComments]);
  const [repliesByComment, setRepliesByComment] = useState({});
  const [replyPages, setReplyPages] = useState({});
  const [loadingReplies, setLoadingReplies] = useState({});
  const [commentAgeNow, setCommentAgeNow] = useState(Date.now());
  const [isCommentKeyboardVisible, setIsCommentKeyboardVisible] = useState(false);
  const likeQueuesRef = useRef(new Map());

  // Picker & Story Editor Modal States
  const [pickerModalVisible, setPickerModalVisible] = useState(false);
  const [storyEditorVisible, setStoryEditorVisible] = useState(false);
  const [uploading, setUploading] = useState(false);
  const uploadInProgressRef = useRef(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadPhase, setUploadPhase] = useState('video');
  const [selectedVideoUri, setSelectedVideoUri] = useState(null);
  const [publishSuccessVisible, setPublishSuccessVisible] = useState(false);
  const isTabActiveRef = useRef(isTabActive);
  const reelsListRef = useRef(null);

  useEffect(() => {
    isTabActiveRef.current = isTabActive;
  }, [isTabActive]);

  const closeCommentsModal = () => {
    commentsRequestGenerationRef.current += 1;
    loadingCommentsRef.current = false;
    loadingRepliesRef.current = {};
    setLoadingComments(false);
    setLoadingReplies({});
    setCommentsModalVisible(false);
    setSelectedReel(null);
    selectedReelIdRef.current = null;
    setReplyingTo(null);
    setExpandedComments({});
    setRepliesByComment({});
    setReplyPages({});
    setCommentPageCursor(null);
    setHasMoreComments(false);
    setCommentLoadError('');
    setIsCommentKeyboardVisible(false);
  };

  // Fetch reels from backend
  const fetchReels = ({
    waitForServer = true,
    force = false,
    reshuffle = false,
    cursor = null,
    append = false
  } = {}) => {
    if (fetchRequestRef.current && !force) return fetchRequestRef.current;

    const requestGeneration = fetchGenerationRef.current + 1;
    fetchGenerationRef.current = requestGeneration;
    const request = (async () => {
      const deadline = Date.now() + (waitForServer ? REEL_FETCH_MAX_WAIT_MS : REEL_FETCH_TIMEOUT_MS);
      let lastError;
      if (!append) setReelsFetchFailed(false);
      if (append) {
        setLoadingMoreReels(true);
        setAppendReelsFailed(false);
      }
      if (reelsRef.current.length === 0) setLoading(true);

      try {
        while (Date.now() < deadline) {
          const remainingMs = deadline - Date.now();
          const controller = new AbortController();
          const timeout = setTimeout(
            () => controller.abort(),
            Math.min(REEL_FETCH_TIMEOUT_MS, remainingMs)
          );

          try {
            const query = new URLSearchParams({ limit: '10' });
            if (cursor) query.set('cursor', cursor);
            const res = await fetch(`${getBaseUrl(serverHost)}/api/reels?${query.toString()}`, {
              headers: authToken ? { Authorization: `Bearer ${authToken}` } : {},
              signal: controller.signal
            });
            const data = await res.json();
            if (requestGeneration !== fetchGenerationRef.current) return;
            if (!res.ok || !data.success) {
              const error = new Error(data.message || `Could not load reels (HTTP ${res.status}).`);
              error.statusCode = res.status;
              throw error;
            }
            if (!Array.isArray(data.data)) throw new Error('Could not load reels.');
            const orderedReels = shuffleReelsByDay(
              data.data,
              feedShuffleSeedRef.current,
              append ? [] : reelsRef.current,
              reshuffle
            );
            const retainedReels = append || !reshuffle
              ? reelsRef.current.filter(
                (existing) => !orderedReels.some((reel) => reel.id === existing.id)
              )
              : [];
            const combinedReels = append
              ? [...reelsRef.current, ...orderedReels.filter(
                (reel) => !reelsRef.current.some((existing) => existing.id === reel.id)
              )]
              : [...orderedReels, ...retainedReels];
            const currentReelIndex = activeReelIdRef.current == null
              ? -1
              : combinedReels.findIndex(
                (reel) => String(reel.id) === activeReelIdRef.current
              );
            const nextActiveIndex = currentReelIndex >= 0 ? currentReelIndex : 0;
            if (currentReelIndex < 0) {
              activeReelIdRef.current = combinedReels[0] ? String(combinedReels[0].id) : null;
            }
            applyReels(combinedReels);
            setHasMoreReels(Boolean(data.hasMore));
            setReelPageCursor(data.nextCursor || null);
            setAppendReelsFailed(false);
            setActiveReelIndex((previousIndex) => {
              if (previousIndex !== nextActiveIndex) {
                shouldRestoreReelPositionRef.current = true;
              }
              return nextActiveIndex;
            });
            setReelsFetchFailed(false);
            return;
          } catch (err) {
            if (requestGeneration !== fetchGenerationRef.current) return;
            lastError = err;
            if (err.statusCode >= 400 && err.statusCode < 500) break;
          } finally {
            clearTimeout(timeout);
          }

          const delayMs = Math.min(REEL_FETCH_RETRY_DELAY_MS, deadline - Date.now());
          if (delayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
          }
        }

        if (requestGeneration === fetchGenerationRef.current) {
          if (append) setAppendReelsFailed(true);
          else setReelsFetchFailed(true);
          console.log('Error fetching reels from server:', lastError?.message || 'Connection timed out.');
        }
      } finally {
        if (requestGeneration === fetchGenerationRef.current) {
          setLoading(false);
          setRefreshing(false);
          setLoadingMoreReels(false);
        }
      }
    })().finally(() => {
      if (requestGeneration === fetchGenerationRef.current) {
        fetchRequestRef.current = null;
      }
    });

    fetchRequestRef.current = request;
    return request;
  };

  useEffect(() => {
    fetchReels();
  }, [serverHost, authToken]);

  useEffect(() => {
    if (!shouldRestoreReelPositionRef.current) return undefined;
    shouldRestoreReelPositionRef.current = false;
    const frame = requestAnimationFrame(() => {
      reelsListRef.current?.scrollToIndex({ index: activeReelIndex, animated: false });
    });
    return () => cancelAnimationFrame(frame);
  }, [activeReelIndex, reels]);

  useEffect(() => {
    if (!authToken) return undefined;

    const socket = io(getBaseUrl(serverHost), {
      transports: ['websocket', 'polling'],
      auth: { token: authToken }
    });
    let hasConnected = false;

    socket.on('connect', () => {
      if (hasConnected) fetchReels();
      hasConnected = true;
    });
    socket.on('connect_error', (error) => {
      console.error('[Leela] Realtime connection failed:', error.message);
    });
    socket.on('reel_like_updated', (event) => {
      if (typeof event?.reelId !== 'string' || !Number.isFinite(event.likesCount)) return;
      applyReels((prev) => prev.map((reel) => (
        reel.id === event.reelId ? { ...reel, likesCount: event.likesCount } : reel
      )));
    });
    socket.on('reel_view_updated', (event) => {
      if (typeof event?.reelId !== 'string' || !Number.isFinite(event.viewsCount)) return;
      applyReels((prev) => prev.map((reel) => (
        reel.id === event.reelId
          ? { ...reel, viewsCount: Math.max(Number(reel.viewsCount) || 0, event.viewsCount) }
          : reel
      )));
    });
    socket.on('reel_deleted', (event) => {
      if (typeof event?.reelId !== 'string' || !event.reelId) return;
      applyReels((prev) => prev.filter((reel) => reel.id !== event.reelId));
      if (selectedReelIdRef.current === event.reelId) {
        closeCommentsModal();
      }
    });
    socket.on('reel_comment_added', (event) => {
      if (
        typeof event?.reelId !== 'string' ||
        !event.comment?.id ||
        !Number.isFinite(event.commentsCount)
      ) return;

      const confirmedComment = { ...event.comment, pending: false };
      applyReels((prev) => prev.map((reel) => (
        reel.id === event.reelId
          ? { ...reel, commentsCount: Math.max(Number(reel.commentsCount) || 0, event.commentsCount) }
          : reel
      )));
      setSelectedReel((prev) => prev?.id === event.reelId
        ? { ...prev, commentsCount: Math.max(Number(prev.commentsCount) || 0, event.commentsCount) }
        : prev);

      if (selectedReelIdRef.current !== event.reelId) return;
      const parentId = confirmedComment.parentCommentId || null;
      if (parentId) {
        setCommentItems((prev) => prev.map((comment) => (
          comment.id === parentId
            ? { ...comment, replyCount: event.parentReplyCount ?? comment.replyCount }
            : comment
        )));
        setRepliesByComment((prev) => {
          const replies = prev[parentId];
          if (!replies && !expandedCommentsRef.current[parentId]) return prev;
          const existingReplies = replies || [];
          const pendingIndex = event.clientMutationId
            ? existingReplies.findIndex((reply) => reply.id === event.clientMutationId)
            : -1;
          if (pendingIndex >= 0) {
            return {
              ...prev,
              [parentId]: existingReplies.map((reply, index) => index === pendingIndex ? confirmedComment : reply)
            };
          }
          if (existingReplies.some((reply) => reply.id === confirmedComment.id)) return prev;
          return { ...prev, [parentId]: [confirmedComment, ...existingReplies] };
        });
      } else {
        setCommentItems((prev) => {
          const pendingIndex = event.clientMutationId
            ? prev.findIndex((comment) => comment.id === event.clientMutationId)
            : -1;
          if (pendingIndex >= 0) {
            return prev.map((comment, index) => index === pendingIndex ? confirmedComment : comment);
          }
          if (prev.some((comment) => comment.id === confirmedComment.id)) return prev;
          return [confirmedComment, ...prev];
        });
      }
    });

    return () => {
      socket.removeAllListeners();
      socket.disconnect();
    };
  }, [serverHost, authToken]);

  const handleRefresh = () => {
    feedShuffleSeedRef.current += 1;
    activeReelIdRef.current = null;
    setHasMoreReels(false);
    setAppendReelsFailed(false);
    setReelPageCursor(null);
    setRefreshing(true);
    setActiveReelIndex(0);
    reelsListRef.current?.scrollToOffset({ offset: 0, animated: false });
    fetchReels({ force: true, reshuffle: true });
  };

  useEffect(() => {
    if (refreshSignal === lastRefreshSignalRef.current) return;
    lastRefreshSignalRef.current = refreshSignal;
    handleRefresh();
  }, [refreshSignal]);

  const handleVideoError = (reelId) => {
    if (!reelId) return;
    const attempts = videoErrorRefreshRef.current.get(reelId) || 0;
    if (attempts >= 2) {
      applyReels((prev) => prev.map((reel) => (
        reel.id === reelId
          ? { ...reel, videoUrl: null, videoUnavailable: true }
          : reel
      )));
      return;
    }
    videoErrorRefreshRef.current.set(reelId, attempts + 1);
    void (async () => {
      try {
        const response = await fetch(
          `${getBaseUrl(serverHost)}/api/reel/${encodeURIComponent(reelId)}`,
          { headers: authToken ? { Authorization: 'Bearer ' + authToken } : {} }
        );
        const result = await response.json();
        if (!response.ok || !result.success || !result.data) {
          throw new Error(result.message || 'Could not reload this reel.');
        }
        applyReels((prev) => prev.map((reel) => (
          reel.id === reelId
            ? {
              ...reel,
              videoUrl: result.data.videoUrl,
              videoUnavailable: Boolean(result.data.videoUnavailable || !result.data.videoUrl),
              videoVersion: Date.now()
            }
            : reel
        )));
      } catch (error) {
        console.warn('[Reels] Could not refresh an expired video URL:', error.message);
        applyReels((prev) => prev.map((reel) => (
          reel.id === reelId
            ? { ...reel, videoUrl: null, videoUnavailable: true }
            : reel
        )));
      }
    })();
  };

  const handleRecordReelView = (reelId) => {
    if (!reelId || !authToken || viewedReelIdsRef.current.has(reelId)) return;
    viewedReelIdsRef.current.add(reelId);
    void (async () => {
      try {
        const response = await fetch(
          `${getBaseUrl(serverHost)}/api/reels/${encodeURIComponent(reelId)}/view`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${authToken}` }
          }
        );
        const result = await response.json().catch(() => ({}));
        if (!response.ok || !result.success || !result.data) {
          const error = new Error(result.message || 'Could not record view.');
          error.statusCode = response.status;
          throw error;
        }
        applyReels((prev) => prev.map((reel) => (
          reel.id === reelId
            ? {
              ...reel,
              viewsCount: Math.max(
                Number(reel.viewsCount) || 0,
                Number(result.data.viewsCount) || 0
              )
            }
            : reel
        )));
      } catch (error) {
        if (!error.statusCode || error.statusCode >= 500) {
          viewedReelIdsRef.current.delete(reelId);
        }
        console.warn('[Reels] Could not record reel view:', error.message);
      }
    })();
  };

  const handleLike = (reelId) => {
    const userId = currentUser?.id;
    if (!userId) {
      Alert.alert('Sign in required', 'Please sign in again to like reels.');
      return;
    }
    applyReels((prev) => prev.map((reel) => {
      if (reel.id !== reelId) return reel;
      const isLiked = !reel.isLiked;
      return {
        ...reel,
        isLiked,
        likesCount: Math.max(0, (Number(reel.likesCount) || 0) + (isLiked ? 1 : -1))
      };
    }));

    const queue = likeQueuesRef.current.get(reelId) || { promise: Promise.resolve(), pending: 0 };
    queue.pending += 1;
    queue.promise = queue.promise.catch(() => {}).then(async () => {
      const response = await fetch(`${getBaseUrl(serverHost)}/api/reels/${reelId}/like`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`
        },
        body: JSON.stringify({})
      });
      const result = await response.json();
      if (!response.ok || !result.success) {
        throw new Error(result.message || 'Could not update your like.');
      }
      queue.pending -= 1;
      if (queue.pending === 0) {
        applyReels((prev) => prev.map((reel) => (
          reel.id === reelId
            ? { ...reel, isLiked: result.data.isLiked, likesCount: result.data.likesCount }
            : reel
        )));
        likeQueuesRef.current.delete(reelId);
      }
    }).catch(async (error) => {
      queue.pending -= 1;
      if (queue.pending === 0) {
        likeQueuesRef.current.delete(reelId);
        try {
          const response = await fetch(
            `${getBaseUrl(serverHost)}/api/reel/${encodeURIComponent(reelId)}`,
            { headers: { Authorization: `Bearer ${authToken}` } }
          );
          if (response.status === 404) {
            applyReels((prev) => prev.filter((reel) => reel.id !== reelId));
            return;
          }
          const result = await response.json();
          if (!response.ok || !result.success || !result.data) {
            throw new Error(result.message || 'Could not refresh the reel.');
          }
          applyReels((prev) => prev.map((reel) => (
            reel.id === reelId
              ? {
                ...reel,
                isLiked: result.data.isLiked,
                likesCount: result.data.likesCount
              }
              : reel
          )));
        } catch (refreshError) {
          console.log('Could not reconcile failed reel like:', refreshError.message);
        }
        Alert.alert('Like not saved', error.message || 'Please try again.');
      }
    });
    likeQueuesRef.current.set(reelId, queue);
  };

  const loadCommentsPage = async (reelId, {
    parentCommentId = null,
    cursor = null,
    append = false
  } = {}) => {
    if (!reelId) return null;
    const requestGeneration = commentsRequestGenerationRef.current;
    if (parentCommentId) {
      if (loadingRepliesRef.current[parentCommentId]) return null;
      loadingRepliesRef.current[parentCommentId] = true;
      setLoadingReplies((prev) => ({ ...prev, [parentCommentId]: true }));
    } else {
      if (loadingCommentsRef.current) return null;
      loadingCommentsRef.current = true;
      setLoadingComments(true);
      setCommentLoadError('');
    }
    const isCurrentRequest = () => (
      requestGeneration === commentsRequestGenerationRef.current &&
      selectedReelIdRef.current === reelId
    );
    try {
      const query = new URLSearchParams({ limit: '20' });
      if (parentCommentId) query.set('parentCommentId', parentCommentId);
      if (cursor) query.set('cursor', cursor);
      const response = await fetch(
        `${getBaseUrl(serverHost)}/api/reels/${encodeURIComponent(reelId)}/comments?${query.toString()}`,
        { headers: { Authorization: 'Bearer ' + authToken } }
      );
      const result = await response.json();
      if (!isCurrentRequest()) return null;
      if (!response.ok || !result.success || !Array.isArray(result.data)) {
        throw new Error(result.message || 'Could not load comments.');
      }

      if (parentCommentId) {
        setRepliesByComment((prev) => {
          const currentReplies = prev[parentCommentId] || [];
          const nextReplies = append
            ? [...currentReplies, ...result.data.filter(
              (reply) => !currentReplies.some((current) => current.id === reply.id)
            )]
            : result.data;
          return { ...prev, [parentCommentId]: nextReplies };
        });
        setReplyPages((prev) => ({
          ...prev,
          [parentCommentId]: {
            hasMore: Boolean(result.hasMore),
            cursor: result.nextCursor || null
          }
        }));
      } else {
        setCommentItems((prev) => append
          ? [...prev, ...result.data.filter((comment) => !prev.some((current) => current.id === comment.id))]
          : result.data
        );
        setCommentPageCursor(result.nextCursor || null);
        setHasMoreComments(Boolean(result.hasMore));
      }
      return result;
    } catch (error) {
      if (!isCurrentRequest()) return null;
      if (!parentCommentId) setCommentLoadError(error.message || 'Could not load comments.');
      throw error;
    } finally {
      if (requestGeneration === commentsRequestGenerationRef.current) {
        if (parentCommentId) {
          delete loadingRepliesRef.current[parentCommentId];
          setLoadingReplies((prev) => ({ ...prev, [parentCommentId]: false }));
        } else {
          loadingCommentsRef.current = false;
          setLoadingComments(false);
        }
      }
    }
  };

  const handleOpenComments = (reel, focusCommentId = null) => {
    if (!reel?.id) return;
    commentsRequestGenerationRef.current += 1;
    const requestGeneration = commentsRequestGenerationRef.current;
    loadingCommentsRef.current = false;
    loadingRepliesRef.current = {};
    setLoadingComments(false);
    setLoadingReplies({});
    selectedReelIdRef.current = reel.id;
    setCommentAgeNow(Date.now());
    setSelectedReel(reel);
    setCommentItems([]);
    setCommentPageCursor(null);
    setHasMoreComments(false);
    setCommentLoadError('');
    setReplyingTo(null);
    expandedCommentsRef.current = {};
    setExpandedComments({});
    setRepliesByComment({});
    setReplyPages({});
    setCommentsModalVisible(true);
    loadCommentsPage(reel.id).then(async (firstPage) => {
      if (!firstPage || requestGeneration !== commentsRequestGenerationRef.current) return;
      if (!focusCommentId) return;
      let loaded = firstPage.data;
      let cursor = firstPage.nextCursor;
      while (cursor && !loaded.some((comment) => comment.id === focusCommentId)) {
        if (requestGeneration !== commentsRequestGenerationRef.current) return;
        const nextPage = await loadCommentsPage(reel.id, { cursor, append: true });
        if (!nextPage) return;
        loaded = [...loaded, ...nextPage.data];
        cursor = nextPage.nextCursor;
      }
      if (requestGeneration !== commentsRequestGenerationRef.current) return;
      if (!loaded.some((comment) => comment.id === focusCommentId)) return;
      expandedCommentsRef.current = { ...expandedCommentsRef.current, [focusCommentId]: true };
      setExpandedComments(expandedCommentsRef.current);
      await loadCommentsPage(reel.id, { parentCommentId: focusCommentId });
      if (requestGeneration !== commentsRequestGenerationRef.current) return;
      const index = loaded.findIndex((comment) => comment.id === focusCommentId);
      if (index < 0) return;
      requestAnimationFrame(() => {
        if (requestGeneration !== commentsRequestGenerationRef.current) return;
        try {
          commentsListRef.current?.scrollToIndex({ index, animated: true });
        } catch (scrollError) {
          console.warn('[Comments] Could not scroll to the requested comment:', scrollError.message);
        }
      });
    }).catch((error) => {
      if (requestGeneration === commentsRequestGenerationRef.current) {
        console.warn('[Comments] Could not load the first comment page:', error.message);
      }
    });
  };

  useEffect(() => {
    if (!reelIdToOpen) {
      reelOpenFetchRef.current = null;
      openedCommentRequestRef.current = null;
      return;
    }
    if (!isTabActive || loading || refreshing) return;

    const currentReels = reelsRef.current;
    const reelIndex = currentReels.findIndex((reel) => String(reel.id) === String(reelIdToOpen));
    if (reelIndex === -1) {
      if (reelsFetchFailed) {
        Alert.alert('Could not open reel', 'Could not load reels. Check your connection and try again.');
        onReelOpened?.(reelIdToOpen);
        return;
      }
      if (reelOpenFetchRef.current === String(reelIdToOpen)) return;
      reelOpenFetchRef.current = String(reelIdToOpen);
      void (async () => {
        try {
          const response = await fetch(
            `${getBaseUrl(serverHost)}/api/reel/${encodeURIComponent(reelIdToOpen)}`,
            { headers: authToken ? { Authorization: 'Bearer ' + authToken } : {} }
          );
          const result = await response.json();
          if (!response.ok || !result.success || !result.data) {
            throw new Error(result.message || 'This reel is no longer available.');
          }
          applyReels((previous) => previous.some((reel) => reel.id === result.data.id)
            ? previous.map((reel) => reel.id === result.data.id ? { ...reel, ...result.data } : reel)
            : [result.data, ...previous]);
        } catch (error) {
          reelOpenFetchRef.current = null;
          Alert.alert('Reel unavailable', error.message || 'This reel is no longer available.');
          onReelOpened?.(reelIdToOpen);
        }
      })();
      return;
    }

    const targetReel = currentReels[reelIndex];
    activeReelIdRef.current = String(targetReel.id);
    setActiveReelIndex(reelIndex);
    reelsListRef.current?.scrollToIndex({ index: reelIndex, animated: false });
    if (
      commentIdToOpen &&
      openedCommentRequestRef.current !== `${reelIdToOpen}:${commentIdToOpen}`
    ) {
      openedCommentRequestRef.current = `${reelIdToOpen}:${commentIdToOpen}`;
      handleOpenComments(targetReel, String(commentIdToOpen));
    }
    onReelOpened?.(reelIdToOpen);
  }, [
    authToken,
    commentIdToOpen,
    isTabActive,
    loading,
    onReelOpened,
    reelIdToOpen,
    reels,
    reelsFetchFailed,
    refreshing,
    serverHost
  ]);

  const handleLoadMoreComments = () => {
    if (!selectedReel?.id || !hasMoreComments || loadingCommentsRef.current || loadingComments) return;
    loadCommentsPage(selectedReel.id, {
      cursor: commentPageCursor,
      append: true
    }).catch((error) => {
      console.warn('[Comments] Could not load more comments:', error.message);
    });
  };

  const handleToggleReplies = (comment) => {
    if (!selectedReel?.id) return;
    const expanded = Boolean(expandedCommentsRef.current[comment.id]);
    expandedCommentsRef.current = { ...expandedCommentsRef.current, [comment.id]: !expanded };
    setExpandedComments(expandedCommentsRef.current);
    if (!expanded && !repliesByComment[comment.id] && !loadingRepliesRef.current[comment.id]) {
      loadCommentsPage(selectedReel.id, { parentCommentId: comment.id }).catch((error) => {
        console.warn('[Comments] Could not load replies:', error.message);
        Alert.alert('Could not load replies', error.message || 'Please try again.');
      });
    }
  };

  const handleStartReply = (comment) => {
    if (!selectedReel?.id || comment.pending) return;
    setReplyingTo({ id: comment.id, user: comment.user });
    expandedCommentsRef.current = { ...expandedCommentsRef.current, [comment.id]: true };
    setExpandedComments(expandedCommentsRef.current);
    if (!repliesByComment[comment.id] && !loadingRepliesRef.current[comment.id]) {
      loadCommentsPage(selectedReel.id, { parentCommentId: comment.id }).catch((error) => {
        console.warn('[Comments] Could not load replies:', error.message);
        Alert.alert('Could not load replies', error.message || 'Please try again.');
      });
    }
  };

  const handleLoadMoreReplies = (commentId) => {
    const page = replyPages[commentId];
    if (!selectedReel?.id || !page?.hasMore || loadingRepliesRef.current[commentId]) return;
    loadCommentsPage(selectedReel.id, {
      parentCommentId: commentId,
      cursor: page.cursor,
      append: true
    }).catch((error) => Alert.alert('Could not load replies', error.message || 'Please try again.'));
  };

  useEffect(() => {
    if (!commentsModalVisible) return undefined;
    const interval = setInterval(() => setCommentAgeNow(Date.now()), 60 * 1000);
    return () => clearInterval(interval);
  }, [commentsModalVisible]);

  useEffect(() => {
    if (!commentsModalVisible) {
      setIsCommentKeyboardVisible(false);
      return undefined;
    }

    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const showSubscription = Keyboard.addListener(showEvent, () => setIsCommentKeyboardVisible(true));
    const hideSubscription = Keyboard.addListener(hideEvent, () => setIsCommentKeyboardVisible(false));
    return () => {
      showSubscription.remove();
      hideSubscription.remove();
    };
  }, [commentsModalVisible]);

  const handlePostComment = () => {
    const text = commentText.trim();
    if (!text || !selectedReel || commentPostingRef.current) return;
    const reelId = selectedReel.id;
    const userYear = currentUser?.academicYear || 'Student';
    const parentComment = replyingTo;
    const optimisticComment = {
      id: `pending_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      user: currentUser?.leelaUsername || 'Student',
      userYear,
      text,
      parentCommentId: parentComment?.id || null,
      replyCount: 0,
      createdAt: new Date().toISOString(),
      pending: true
    };
    commentPostingRef.current = true;
    if (parentComment) {
      setRepliesByComment((prev) => ({
        ...prev,
        [parentComment.id]: [optimisticComment, ...(prev[parentComment.id] || [])]
      }));
      setCommentItems((prev) => prev.map((comment) => (
        comment.id === parentComment.id
          ? { ...comment, replyCount: (Number(comment.replyCount) || 0) + 1 }
          : comment
      )));
    } else {
      setCommentItems((prev) => [optimisticComment, ...prev]);
    }
    setSelectedReel((prev) => prev?.id === reelId
      ? { ...prev, commentsCount: (Number(prev.commentsCount) || 0) + 1 }
      : prev);
    applyReels((prev) => prev.map((reel) => (
      reel.id === reelId
        ? { ...reel, commentsCount: (Number(reel.commentsCount) || 0) + 1 }
        : reel
    )));
    setCommentText('');
    setCommentPosting(true);
    void (async () => {
      try {
        const response = await fetch(`${getBaseUrl(serverHost)}/api/reels/${reelId}/comments`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${authToken}`
          },
          body: JSON.stringify({
            text,
            parentCommentId: parentComment?.id,
            clientMutationId: optimisticComment.id
          })
        });
        const result = await response.json();
        if (!response.ok || !result.success || !result.data) {
          throw new Error(result.message || 'Could not save your comment.');
        }
        const confirmedComment = { ...result.data, pending: false };
        if (parentComment) {
          if (selectedReelIdRef.current === reelId) {
            setRepliesByComment((prev) => {
              const replies = prev[parentComment.id] || [];
              if (replies.some((reply) => reply.id === confirmedComment.id)) return prev;
              return {
                ...prev,
                [parentComment.id]: replies.map((reply) => (
                  reply.id === optimisticComment.id ? confirmedComment : reply
                ))
              };
            });
          }
        } else if (selectedReelIdRef.current === reelId) {
          setCommentItems((prev) => {
            if (prev.some((comment) => comment.id === confirmedComment.id)) return prev;
            return prev.map((comment) => (
              comment.id === optimisticComment.id ? confirmedComment : comment
            ));
          });
        }
        setSelectedReel((prev) => prev?.id === reelId
          ? { ...prev, commentsCount: Math.max(Number(prev.commentsCount) || 0, Number(result.commentsCount) || 0) }
          : prev);
        applyReels((prev) => prev.map((reel) => (
          reel.id === reelId
            ? { ...reel, commentsCount: Math.max(Number(reel.commentsCount) || 0, Number(result.commentsCount) || 0) }
            : reel
        )));
        if (selectedReelIdRef.current === reelId) setReplyingTo(null);
      } catch (error) {
        if (selectedReelIdRef.current === reelId) {
          if (parentComment) {
            setRepliesByComment((prev) => ({
              ...prev,
              [parentComment.id]: (prev[parentComment.id] || [])
                .filter((reply) => reply.id !== optimisticComment.id)
            }));
            setCommentItems((prev) => prev.map((comment) => (
              comment.id === parentComment.id
                ? { ...comment, replyCount: Math.max(0, (Number(comment.replyCount) || 1) - 1) }
                : comment
            )));
          } else {
            setCommentItems((prev) => prev.filter((comment) => comment.id !== optimisticComment.id));
          }
        }
        setSelectedReel((prev) => prev?.id === reelId ? {
          ...prev,
          commentsCount: Math.max(0, (Number(prev.commentsCount) || 1) - 1)
        } : prev);
        applyReels((prev) => prev.map((reel) => (
          reel.id === reelId
            ? { ...reel, commentsCount: Math.max(0, (Number(reel.commentsCount) || 1) - 1) }
            : reel
        )));
        if (selectedReelIdRef.current === reelId) setCommentText((currentText) => currentText || text);
        Alert.alert('Comment not saved', error.message || 'Please try again.');
      } finally {
        commentPostingRef.current = false;
        setCommentPosting(false);
      }
    })();
  };

  const handleShare = async (reel) => {
    try {
      const reelUrl = `${REEL_SHARE_BASE_URL}/reel/${encodeURIComponent(reel.id)}`;
      await Share.share({
        message: `Watch "${reel.caption || 'this reel'}" on Leela!\n${reelUrl}`,
        url: reelUrl
      });
    } catch (err) {
      console.log('Share error:', err);
    }
  };

  const handleReportReel = (reel) => {
    if (!reel?.id || reportSubmittingRef.current) return;
    if (!currentUser?.id) {
      Alert.alert('Sign in required', 'Please sign in again to report a reel.');
      return;
    }
    if (reel.creatorId === currentUser.id) {
      Alert.alert('Cannot report your reel', 'You cannot report a reel posted by your account.');
      return;
    }
    setReelToReport(reel);
  };

  const submitReelReport = async (reason) => {
    if (!reelToReport || reportSubmittingRef.current) return;
    const reportedReel = reelToReport;
    reportSubmittingRef.current = true;
    setReportSubmitting(true);
    try {
      const response = await fetch(
        `${getBaseUrl(serverHost)}/api/reels/${encodeURIComponent(reportedReel.id)}/report`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${authToken}`
          },
          body: JSON.stringify({ reason })
        }
      );
      const result = await response.json();
      if (!response.ok || !result.success) {
        throw new Error(result.message || 'Could not submit this report.');
      }
      setReelToReport(null);
      Alert.alert('Report submitted', 'Thank you. The PMC moderation team will review this reel.');
    } catch (error) {
      Alert.alert('Report not sent', error.message || 'Please try again.');
    } finally {
      reportSubmittingRef.current = false;
      setReportSubmitting(false);
    }
  };

  const handleRecordVideoWithCamera = async () => {
    try {
      setPickerModalVisible(false);
      const perm = await ImagePicker.requestCameraPermissionsAsync();
      if (!perm.granted) {
        Alert.alert('Permission Required', 'Camera permission is needed to record reels.');
        return;
      }

      const res = await ImagePicker.launchCameraAsync({
        mediaTypes: ['videos'],
        quality: 0.8,
        videoMaxDuration: MAX_REEL_DURATION_SECONDS
      });

      if (!res.canceled && res.assets && res.assets[0]) {
        setSelectedVideoUri(res.assets[0].uri);
        setPickerModalVisible(false);
        setStoryEditorVisible(true);
      }
    } catch (err) {
      console.log('Camera recording error:', err);
      Alert.alert('Camera Error', 'Could not open camera to record video.');
    }
  };

  const handlePickVideoFromGallery = async () => {
    try {
      setPickerModalVisible(false);
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) {
        Alert.alert('Permission Required', 'Gallery access is needed to select videos.');
        return;
      }

      const res = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['videos'],
        quality: 0.8
      });

      if (!res.canceled && res.assets && res.assets[0]) {
        setSelectedVideoUri(res.assets[0].uri);
        setPickerModalVisible(false);
        setStoryEditorVisible(true);
      }
    } catch (err) {
      console.log('Gallery pick error:', err);
    }
  };

  const handlePublishReel = async ({
    trimStart,
    trimEnd,
    caption,
    selectedAudio,
    audioStart,
    cropMode,
    audioMode
  }) => {
    if (uploadInProgressRef.current) return;
    if (!selectedVideoUri) {
      Alert.alert('No Video', 'Please select a video file first.');
      return;
    }

    uploadInProgressRef.current = true;
    let stagedAudioId = null;
    const shouldUploadMusic = selectedAudio && (audioMode === 'music' || audioMode === 'both');
    try {
      setUploading(true);
      setUploadProgress(0);
      setUploadPhase(shouldUploadMusic ? 'music' : 'video');
      setStoryEditorVisible(false);

      const reelCaption = caption?.trim() || 'Campus vibes on Leela';
      const uploadUrl = `${getBaseUrl(serverHost)}/api/reels/upload`;
      let audioFields = {};

      if (shouldUploadMusic) {
        const audioUrl = `${getBaseUrl(serverHost)}/api/reels/audio-upload`;
        const audioResult = await uploadMediaFile(audioUrl, selectedAudio.uri, {
          fields: {},
          authToken,
          fieldName: 'audio',
          mimeType: selectedAudio.mimeType || 'audio/mpeg',
          onProgress: (progress) => setUploadProgress(Math.floor(progress * 0.1))
        });
        stagedAudioId = audioResult.audioUploadId;
        if (!stagedAudioId) {
          throw new Error('The server did not confirm the music upload. Please try again.');
        }
        setUploadProgress(10);
        audioFields = {
          audioUploadId: stagedAudioId,
          audioTitle: selectedAudio.name?.trim().slice(0, 120) || 'Selected music'
        };
      }

      setUploadPhase('video');
      const uploadResult = await uploadMediaFile(uploadUrl, selectedVideoUri, {
        fieldName: 'video',
        fields: {
          caption: reelCaption,
          audioTitle: audioFields.audioTitle || 'Original Audio',
          audioUploadId: audioFields.audioUploadId,
          trimStart: String(trimStart),
          trimEnd: String(trimEnd),
          audioStart: String(audioStart || 0),
          audioMode: audioMode || (selectedAudio ? 'both' : 'original'),
          cropMode: cropMode || '9:16',
          muteOriginalAudio: String(audioMode === 'music' || audioMode === 'muted')
        },
        authToken,
        onProgress: (progress) => {
          setUploadPhase(progress >= 99 ? 'processing' : 'video');
          setUploadProgress((shouldUploadMusic ? 10 : 0) + Math.floor(progress * (shouldUploadMusic ? 0.89 : 0.98)));
        }
      });
      stagedAudioId = null;

      if (uploadResult && uploadResult.success) {
        setUploadProgress(100);
        setStoryEditorVisible(false);
        const createdReel = uploadResult.data;
        if (createdReel?.id) {
          applyReels((prev) => (
            prev.some((reel) => reel.id === createdReel.id)
              ? prev.map((reel) => (reel.id === createdReel.id ? { ...reel, ...createdReel } : reel))
              : [createdReel, ...prev]
          ));
          activeReelIdRef.current = String(createdReel.id);
          shouldRestoreReelPositionRef.current = true;
          setActiveReelIndex(0);
          reelsListRef.current?.scrollToOffset({ offset: 0, animated: false });
        }
        setSelectedVideoUri(null);
        if (isTabActiveRef.current) setPublishSuccessVisible(true);
        void fetchReels({ waitForServer: false, force: true });
      } else {
        throw new Error(uploadResult?.message || 'Server rejected upload');
      }
    } catch (err) {
      console.log('Upload error:', err);
      setSelectedVideoUri(null);
      if (stagedAudioId) {
        try {
          const cleanupResponse = await fetch(
            `${getBaseUrl(serverHost)}/api/reels/audio-upload/${encodeURIComponent(stagedAudioId)}`,
            {
              method: 'DELETE',
              headers: { Authorization: 'Bearer ' + authToken }
            }
          );
          if (!cleanupResponse.ok) {
            console.warn('[Reels] Staged music cleanup was not confirmed by the server.');
          }
        } catch (cleanupError) {
          console.warn('[Reels] Could not clean up staged music:', cleanupError);
        }
      }
      if (isTabActiveRef.current) {
        Alert.alert('Could Not Publish Reel', getPublishErrorMessage(err));
      }
    } finally {
      uploadInProgressRef.current = false;
      setUploading(false);
      setUploadPhase('video');
    }
  };

  const onViewableItemsChanged = useRef(({ viewableItems }) => {
    if (viewableItems && viewableItems.length > 0) {
      const visibleItem = viewableItems.find(
        (token) => String(token.item.id) === activeReelIdRef.current
      ) || viewableItems[0];
      activeReelIdRef.current = String(visibleItem.item.id);
      setActiveReelIndex(visibleItem.index || 0);
    }
  }).current;

  return (
    <View style={styles.container} onLayout={handleContainerLayout}>
      {/* Top Header Floating Overlay */}
      <View style={styles.topBar}>
        <View style={{ flexDirection: 'row', alignItems: 'center' }}>
          <Text style={styles.appTitle}>Leela</Text>
          <View style={styles.campusBadge}>
            <Text style={styles.campusBadgeText}>MANIT</Text>
          </View>
        </View>

        <View style={{ flexDirection: 'row', alignItems: 'center' }}>
          <TouchableOpacity style={styles.iconButton} onPress={() => setIsMuted(!isMuted)}>
            <Ionicons name={isMuted ? 'volume-mute' : 'volume-high'} size={20} color="#fff" />
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.uploadButton}
            onPress={() => setPickerModalVisible(true)}
            disabled={uploading}
            activeOpacity={uploading ? 1 : 0.85}
          >
            <Ionicons name="add" size={18} color="#fff" />
            <Text style={styles.uploadButtonText}>Post</Text>
          </TouchableOpacity>
        </View>
      </View>

      {uploading && (
        <View style={styles.uploadStatusBanner} pointerEvents="none">
          <Ionicons name="cloud-upload-outline" size={18} color="#a5f3fc" />
          <View style={styles.uploadStatusTextGroup}>
            <Text style={styles.uploadStatusTitle}>
              {uploadPhase === 'music'
                ? 'Uploading selected music'
                : uploadPhase === 'processing'
                  ? 'Processing your reel'
                  : 'Uploading your reel'}
            </Text>
            <View style={styles.uploadStatusTrack}>
              <View style={[styles.uploadStatusFill, { width: `${uploadProgress}%` }]} />
            </View>
          </View>
          <Text style={styles.uploadStatusPercent}>{uploadProgress}%</Text>
        </View>
      )}

      {loading && reels.length === 0 ? (
        <View style={styles.emptyContainer}>
          <ActivityIndicator size="large" color="#f472b6" />
          <Text style={styles.emptyTitle}>Connecting to Leela</Text>
          <Text style={styles.emptySubtitle}>
            Loading reels. This can take up to a minute.
          </Text>
        </View>
      ) : reelsFetchFailed && reels.length === 0 ? (
        <View style={styles.emptyContainer}>
          <View style={styles.emptyIconBox}>
            <Ionicons name="cloud-offline-outline" size={42} color="#f472b6" />
          </View>
          <Text style={styles.emptyTitle}>Could not connect to Leela</Text>
          <Text style={styles.emptySubtitle}>
            Check your internet connection and try again.
          </Text>
          <TouchableOpacity
            style={styles.postFirstBtn}
            onPress={() => fetchReels()}
          >
            <Ionicons name="refresh" size={20} color="#ffffff" style={{ marginRight: 6 }} />
            <Text style={styles.postFirstBtnText}>Retry</Text>
          </TouchableOpacity>
        </View>
      ) : reels.length === 0 ? (
        <View style={styles.emptyContainer}>
          <View style={styles.emptyIconBox}>
            <Ionicons name="videocam-outline" size={48} color="#ec4899" />
          </View>
          <Text style={styles.emptyTitle}>No Reels on Leela Yet</Text>
          <Text style={styles.emptySubtitle}>
            Be the first MANIT student to post a campus reel!
          </Text>
          <TouchableOpacity
            style={styles.postFirstBtn}
            onPress={() => setPickerModalVisible(true)}
            disabled={uploading}
          >
            <Ionicons name="add" size={20} color="#ffffff" style={{ marginRight: 6 }} />
            <Text style={styles.postFirstBtnText}>Post First Reel</Text>
          </TouchableOpacity>
        </View>
      ) : (
        <FlatList
          ref={reelsListRef}
          data={reels}
          keyExtractor={(item) => item.id}
          pagingEnabled
          showsVerticalScrollIndicator={false}
          snapToInterval={reelHeight}
          snapToAlignment="start"
          decelerationRate="fast"
          getItemLayout={(data, index) => ({
            length: reelHeight,
            offset: reelHeight * index,
            index
          })}
          onRefresh={handleRefresh}
          refreshing={refreshing}
          onEndReached={() => {
            if (hasMoreReels && !appendReelsFailed && !loadingMoreReels && reelPageCursor) {
              fetchReels({ waitForServer: false, cursor: reelPageCursor, append: true });
            }
          }}
          onEndReachedThreshold={0.6}
          ListFooterComponent={loadingMoreReels ? (
            <ActivityIndicator style={{ paddingVertical: 18 }} color="#f472b6" />
          ) : appendReelsFailed ? (
            <View style={styles.appendReelsRetryWrap}>
              <TouchableOpacity
                style={styles.appendReelsRetryButton}
                onPress={() => {
                  if (!loadingMoreReels && reelPageCursor) {
                    fetchReels({ waitForServer: false, cursor: reelPageCursor, append: true });
                  }
                }}
              >
                <Ionicons name="refresh" size={16} color="#f9a8d4" style={{ marginRight: 6 }} />
                <Text style={styles.appendReelsRetryText}>Could not load more reels. Tap to retry</Text>
              </TouchableOpacity>
            </View>
          ) : null}
          initialNumToRender={1}
          maxToRenderPerBatch={1}
          windowSize={3}
          onViewableItemsChanged={onViewableItemsChanged}
          viewabilityConfig={{ itemVisiblePercentThreshold: 75 }}
          renderItem={({ item, index }) => (
            <ReelItem
              item={item}
              isActive={index === activeReelIndex}
              isTabActive={
                isTabActive &&
                !pickerModalVisible &&
                !storyEditorVisible &&
                !commentsModalVisible &&
                !reelToReport &&
                !publishSuccessVisible
              }
              isMuted={isMuted}
              height={reelHeight}
              onLike={handleLike}
              onOpenComments={handleOpenComments}
              onShare={handleShare}
              onReport={handleReportReel}
              onVideoError={handleVideoError}
              onViewed={handleRecordReelView}
            />
          )}
        />
      )}

      {/* Slide-Up Comments Modal */}
      <Modal
        visible={commentsModalVisible}
        transparent={true}
        animationType="slide"
        onRequestClose={closeCommentsModal}
      >
        <KeyboardAvoidingView
          style={styles.commentsBackdrop}
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          keyboardVerticalOffset={0}
        >
          <View style={styles.commentsSheet}>
            <View style={styles.sheetHandle} />

            <View style={styles.commentsHeader}>
              <Text style={styles.commentsTitle}>Comments</Text>
              <TouchableOpacity onPress={closeCommentsModal}>
                <Ionicons name="close" size={24} color="#94a3b8" />
              </TouchableOpacity>
            </View>

            <FlatList
              ref={commentsListRef}
              style={styles.commentsList}
              data={commentItems}
              keyExtractor={(item) => item.id}
              contentContainerStyle={{ paddingVertical: 10 }}
              keyboardShouldPersistTaps="handled"
              onEndReached={handleLoadMoreComments}
              onEndReachedThreshold={0.4}
              onScrollToIndexFailed={(info) => {
                commentsListRef.current?.scrollToOffset({
                  offset: Math.max(0, info.averageItemLength * info.index),
                  animated: true
                });
                setTimeout(() => {
                  try {
                    commentsListRef.current?.scrollToIndex({
                      index: info.index,
                      animated: true,
                      viewPosition: 0.2
                    });
                  } catch (scrollError) {
                    console.warn('[Comments] Could not finish scrolling to the comment:', scrollError.message);
                  }
                }, 150);
              }}
              ListFooterComponent={loadingComments ? (
                <ActivityIndicator style={{ paddingVertical: 14 }} color="#f472b6" />
              ) : hasMoreComments ? (
                <TouchableOpacity onPress={handleLoadMoreComments} style={styles.loadMoreCommentsButton}>
                  <Text style={styles.replyActionText}>Load older comments</Text>
                </TouchableOpacity>
              ) : null}
              renderItem={({ item }) => (
                <View style={styles.commentRow}>
                  <View style={styles.commentAvatar}>
                    <Ionicons name="person" size={14} color="#cbd5e1" />
                  </View>
                  <View style={{ flex: 1, marginLeft: 10 }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                      <Text style={styles.commentUser}>{item.user}</Text>
                      {item.userYear ? (
                        <View style={styles.commentYearPill}>
                          <Text style={styles.commentYearText}>{formatYearShort(item.userYear)}</Text>
                        </View>
                      ) : null}
                      <Text style={[styles.commentTime, item.pending && styles.pendingCommentTime]}>
                        {item.pending
                          ? 'Sending…'
                          : item.createdAt
                            ? formatCommentAge(item.createdAt, commentAgeNow)
                            : item.time || 'Time unavailable'}
                      </Text>
                    </View>
                    <Text style={styles.commentContent}>{item.text}</Text>
                    <View style={styles.commentActions}>
                      <TouchableOpacity
                        onPress={() => handleStartReply(item)}
                        disabled={item.pending}
                      >
                        <Text style={styles.replyActionText}>Reply</Text>
                      </TouchableOpacity>
                      {item.replyCount > 0 && (
                        <TouchableOpacity onPress={() => handleToggleReplies(item)}>
                          <Text style={styles.replyActionText}>
                            {expandedComments[item.id] ? 'Hide replies' : `View ${item.replyCount} ${item.replyCount === 1 ? 'reply' : 'replies'}`}
                          </Text>
                        </TouchableOpacity>
                      )}
                    </View>
                    {expandedComments[item.id] && (
                      <View style={styles.repliesList}>
                        {(repliesByComment[item.id] || []).map((reply) => (
                          <View key={reply.id} style={styles.replyRow}>
                            <Text style={styles.commentUser}>{reply.user}</Text>
                            <Text style={[styles.commentTime, reply.pending && styles.pendingCommentTime]}>
                              {reply.pending ? 'Sending…' : formatCommentAge(reply.createdAt, commentAgeNow)}
                            </Text>
                            <Text style={styles.commentContent}>{reply.text}</Text>
                          </View>
                        ))}
                        {loadingReplies[item.id] && (
                          <ActivityIndicator style={{ paddingVertical: 8 }} color="#f472b6" />
                        )}
                        {replyPages[item.id]?.hasMore && (
                          <TouchableOpacity
                            onPress={() => handleLoadMoreReplies(item.id)}
                            style={styles.loadMoreCommentsButton}
                          >
                            <Text style={styles.replyActionText}>Load older replies</Text>
                          </TouchableOpacity>
                        )}
                      </View>
                    )}
                  </View>
                </View>
              )}
              ListEmptyComponent={
                <Text style={styles.noCommentsText}>
                  {loadingComments
                    ? 'Loading comments…'
                    : commentLoadError || 'No comments yet. Be the first to drop a comment!'}
                </Text>
              }
            />

            <View
              style={[
                styles.commentComposerAvoider,
                { paddingBottom: insets.bottom },
                isCommentKeyboardVisible && styles.commentKeyboardLift
              ]}
            >
              {replyingTo && (
                <View style={styles.replyingToBanner}>
                  <Text style={styles.replyingToText}>Replying to {replyingTo.user}</Text>
                  <TouchableOpacity onPress={() => setReplyingTo(null)}>
                    <Ionicons name="close-circle" size={19} color="#cbd5e1" />
                  </TouchableOpacity>
                </View>
              )}
              <View style={styles.addCommentBar}>
                <TextInput
                  style={styles.commentInput}
                  placeholder={replyingTo ? `Reply to ${replyingTo.user}...` : 'Add comment...'}
                  placeholderTextColor="#64748b"
                  value={commentText}
                  onChangeText={setCommentText}
                />
                <TouchableOpacity
                  style={[styles.postButton, (!commentText.trim() || commentPosting) && { opacity: 0.5 }]}
                  onPress={handlePostComment}
                  disabled={!commentText.trim() || commentPosting}
                >
                  <Text style={styles.postButtonText}>
                    {commentPosting ? 'Posting...' : replyingTo ? 'Reply' : 'Post'}
                  </Text>
                </TouchableOpacity>
              </View>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      <Modal
        visible={Boolean(reelToReport)}
        transparent
        animationType="slide"
        onRequestClose={() => {
          if (!reportSubmittingRef.current) setReelToReport(null);
        }}
      >
        <View style={styles.commentsBackdrop}>
          <View style={styles.reportSheet}>
            <View style={styles.sheetHandle} />
            <Text style={styles.commentsTitle}>Report this reel</Text>
            <Text style={styles.reportDescription}>Choose a reason to send it to PMC moderation.</Text>
            {[
              'Harassment or bullying',
              'Explicit content',
              'Hate or discrimination',
              'Spam or misleading',
              'Other'
            ].map(reason => (
              <TouchableOpacity
                key={reason}
                style={styles.reportReasonButton}
                onPress={() => submitReelReport(reason)}
                disabled={reportSubmitting}
              >
                <Text style={styles.reportReasonText}>{reason}</Text>
                {reportSubmitting ? (
                  <ActivityIndicator size="small" color="#ec4899" />
                ) : (
                  <Ionicons name="chevron-forward" size={16} color="#94a3b8" />
                )}
              </TouchableOpacity>
            ))}
            <TouchableOpacity
              style={styles.reportCancelButton}
              onPress={() => setReelToReport(null)}
              disabled={reportSubmitting}
            >
              <Text style={styles.reportCancelText}>Cancel</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* Video Source Selection Sheet (Camera vs Gallery) */}
      <Modal
        visible={pickerModalVisible}
        transparent={true}
        animationType="fade"
        onRequestClose={() => setPickerModalVisible(false)}
      >
        <TouchableOpacity
          style={styles.pickerModalBackdrop}
          activeOpacity={1}
          onPress={() => setPickerModalVisible(false)}
        >
          <View style={styles.pickerModalCard}>
            <View style={styles.uploadCardHeader}>
              <Text style={styles.uploadCardTitle}>Create Campus Reel</Text>
              <TouchableOpacity onPress={() => setPickerModalVisible(false)}>
                <Ionicons name="close" size={24} color="#94a3b8" />
              </TouchableOpacity>
            </View>

            <View style={styles.pickerOptionsRow}>
              <TouchableOpacity
                style={styles.pickerOptionBtn}
                onPress={handleRecordVideoWithCamera}
                activeOpacity={0.85}
              >
                <Ionicons name="camera" size={26} color="#ec4899" />
                <Text style={styles.pickerOptionText}>Shoot Camera</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={styles.pickerOptionBtn}
                onPress={handlePickVideoFromGallery}
                activeOpacity={0.85}
              >
                <Ionicons name="images" size={26} color="#38bdf8" />
                <Text style={styles.pickerOptionText}>Gallery Pick</Text>
              </TouchableOpacity>
            </View>
          </View>
        </TouchableOpacity>
      </Modal>

      {/* FULLSCREEN WHATSAPP-STYLE SLIDE AND TRIM STORY EDITOR */}
      <Modal
        visible={storyEditorVisible && !!selectedVideoUri}
        animationType="slide"
        onRequestClose={() => {
          if (!uploading) setStoryEditorVisible(false);
        }}
      >
        {storyEditorVisible && selectedVideoUri && (
          <VideoStoryEditor
            videoUri={selectedVideoUri}
            currentUser={currentUser}
            uploading={uploading}
            uploadProgress={uploadProgress}
            onClose={() => {
              setStoryEditorVisible(false);
              setSelectedVideoUri(null);
            }}
            onPublish={handlePublishReel}
            onEnsureVisible={onEnsureVisible}
          />
        )}
      </Modal>

      <Modal
        visible={publishSuccessVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setPublishSuccessVisible(false)}
      >
        <View style={styles.publishSuccessBackdrop}>
          <View style={styles.publishSuccessCard}>
            <View style={styles.publishSuccessIcon}>
              <Ionicons name="checkmark" size={34} color="#a7f3d0" />
            </View>
            <Text style={styles.publishSuccessEyebrow}>LEELA • CAMPUS MOMENTS</Text>
            <Text style={styles.publishSuccessTitle}>Your reel is live!</Text>
            <Text style={styles.publishSuccessMessage}>
              Your trimmed video has been published. It’s ready for the campus to see.
            </Text>
            <TouchableOpacity
              style={styles.publishSuccessButton}
              onPress={() => setPublishSuccessVisible(false)}
              activeOpacity={0.85}
            >
              <Text style={styles.publishSuccessButtonText}>Back to reels</Text>
              <Ionicons name="arrow-forward" size={18} color="#ffffff" />
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#000000'
  },
  topBar: {
    position: 'absolute',
    top: 46,
    left: 14,
    right: 14,
    zIndex: 20,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 18,
    backgroundColor: 'rgba(7, 8, 12, 0.72)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.1)'
  },
  uploadStatusBanner: {
    position: 'absolute',
    top: 100,
    left: 16,
    right: 16,
    zIndex: 19,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 16,
    backgroundColor: 'rgba(15, 23, 42, 0.94)',
    borderWidth: 1,
    borderColor: 'rgba(34, 211, 238, 0.25)'
  },
  uploadStatusTextGroup: {
    flex: 1,
    gap: 6
  },
  uploadStatusTitle: {
    color: '#e2e8f0',
    fontSize: 12,
    fontWeight: '700'
  },
  uploadStatusTrack: {
    height: 3,
    borderRadius: 2,
    overflow: 'hidden',
    backgroundColor: 'rgba(148, 163, 184, 0.25)'
  },
  uploadStatusFill: {
    height: '100%',
    borderRadius: 2,
    backgroundColor: '#22d3ee'
  },
  uploadStatusPercent: {
    minWidth: 38,
    color: '#cffafe',
    fontSize: 12,
    fontWeight: '800',
    textAlign: 'right',
    fontVariant: ['tabular-nums']
  },
  appTitle: {
    fontSize: 22,
    fontWeight: '900',
    color: '#ffffff',
    letterSpacing: 0.5
  },
  campusBadge: {
    backgroundColor: '#ec4899',
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 8,
    marginLeft: 8
  },
  campusBadgeText: {
    color: '#fff',
    fontSize: 10,
    fontWeight: '800'
  },
  iconButton: {
    width: 34,
    height: 34,
    borderRadius: 12,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 8,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)'
  },
  uploadButton: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#ec4899',
    paddingHorizontal: 13,
    paddingVertical: 8,
    borderRadius: 13
  },
  uploadButtonText: {
    color: '#fff',
    fontWeight: '700',
    fontSize: 12,
    marginLeft: 2
  },
  emptyContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 32
  },
  emptyIconBox: {
    width: 90,
    height: 90,
    borderRadius: 45,
    backgroundColor: '#191122',
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 20,
    borderWidth: 1,
    borderColor: 'rgba(236, 72, 153, 0.3)'
  },
  emptyTitle: {
    color: '#f8fafc',
    fontSize: 20,
    fontWeight: '700',
    marginBottom: 8
  },
  emptySubtitle: {
    color: '#94a3b8',
    fontSize: 14,
    textAlign: 'center',
    marginBottom: 24,
    lineHeight: 20
  },
  postFirstBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#ec4899',
    paddingHorizontal: 20,
    paddingVertical: 12,
    borderRadius: 22
  },
  postFirstBtnText: {
    color: '#ffffff',
    fontWeight: '700',
    fontSize: 14
  },
  reelContainer: {
    width: SCREEN_WIDTH,
    backgroundColor: '#07080c',
    justifyContent: 'flex-end'
  },
  bottomOverlay: {
    marginLeft: 14,
    marginBottom: 22,
    paddingHorizontal: 14,
    paddingVertical: 13,
    width: '77%',
    borderRadius: 18,
    backgroundColor: 'rgba(7, 8, 12, 0.72)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.1)'
  },
  creatorInfo: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 8
  },
  creatorAvatarBox: {
    width: 34,
    height: 34,
    borderRadius: 12,
    backgroundColor: '#1e2438',
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 10,
    borderWidth: 1,
    borderColor: 'rgba(236, 72, 153, 0.36)'
  },
  creatorName: {
    color: '#ffffff',
    fontWeight: '700',
    fontSize: 14
  },
  creatorYearText: {
    color: '#f472b6',
    fontSize: 11,
    fontWeight: '600',
    marginTop: 1
  },
  storyYearTagText: {
    color: '#cbd5e1',
    fontSize: 12,
    fontWeight: '600'
  },
  caption: {
    color: '#f1f5f9',
    fontSize: 13,
    lineHeight: 19,
    marginBottom: 11
  },
  soundPill: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(0,0,0,0.5)',
    alignSelf: 'flex-start',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 12
  },
  soundText: {
    color: '#e2e8f0',
    fontSize: 12,
    marginLeft: 6
  },
  sideActions: {
    position: 'absolute',
    right: 12,
    bottom: 25,
    alignItems: 'center',
    paddingVertical: 10,
    paddingHorizontal: 5,
    borderRadius: 24,
    backgroundColor: 'rgba(7, 8, 12, 0.52)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)'
  },
  actionItem: {
    alignItems: 'center',
    marginBottom: 13
  },
  actionIconCircle: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    justifyContent: 'center',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.12)'
  },
  likedActionCircle: {
    backgroundColor: 'rgba(239, 68, 68, 0.18)',
    borderColor: 'rgba(239, 68, 68, 0.28)'
  },
  actionCount: {
    color: '#fff',
    fontSize: 12,
    fontWeight: '600',
    marginTop: 4
  },
  commentsBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.6)',
    justifyContent: 'flex-end'
  },
  commentsSheet: {
    backgroundColor: '#111420',
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    height: '60%',
    maxHeight: '85%',
    padding: 16
  },
  commentsList: {
    flex: 1,
    minHeight: 0
  },
  commentComposerAvoider: {
    zIndex: 1,
    elevation: 1
  },
  commentKeyboardLift: {
    marginBottom: 46
  },
  reportSheet: {
    backgroundColor: '#111420',
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    paddingHorizontal: 20,
    paddingTop: 14,
    paddingBottom: 28
  },
  reportDescription: {
    color: '#94a3b8',
    fontSize: 12,
    marginTop: 6,
    marginBottom: 14
  },
  reportReasonButton: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderBottomWidth: 1,
    borderBottomColor: '#1e2438'
  },
  reportReasonText: {
    color: '#e2e8f0',
    fontSize: 14
  },
  reportCancelButton: {
    alignItems: 'center',
    paddingVertical: 14,
    marginTop: 6
  },
  reportCancelText: {
    color: '#f472b6',
    fontSize: 14,
    fontWeight: '700'
  },
  sheetHandle: {
    width: 40,
    height: 4,
    backgroundColor: '#334155',
    borderRadius: 2,
    alignSelf: 'center',
    marginBottom: 12
  },
  commentsHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingBottom: 12,
    borderBottomWidth: 1,
    borderBottomColor: '#1e2438'
  },
  commentsTitle: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '700'
  },
  commentRow: {
    flexDirection: 'row',
    marginVertical: 8
  },
  commentAvatar: {
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: '#1e293b',
    justifyContent: 'center',
    alignItems: 'center'
  },
  commentUser: {
    color: '#ec4899',
    fontWeight: '700',
    fontSize: 13,
    marginRight: 6
  },
  commentYearPill: {
    backgroundColor: 'rgba(56, 189, 248, 0.12)',
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: 'rgba(56, 189, 248, 0.25)',
    marginRight: 6
  },
  commentYearText: {
    color: '#38bdf8',
    fontSize: 9.5,
    fontWeight: '700',
    textTransform: 'uppercase'
  },
  commentTime: {
    color: '#64748b',
    fontSize: 11
  },
  pendingCommentTime: {
    color: '#a78bfa'
  },
  commentContent: {
    color: '#e2e8f0',
    fontSize: 13,
    marginTop: 2
  },
  commentActions: {
    flexDirection: 'row',
    gap: 16,
    marginTop: 7
  },
  replyActionText: {
    color: '#f472b6',
    fontSize: 12,
    fontWeight: '600'
  },
  repliesList: {
    marginTop: 8,
    marginLeft: 6,
    paddingLeft: 10,
    borderLeftWidth: 1,
    borderLeftColor: '#30364a'
  },
  replyRow: {
    marginVertical: 6
  },
  loadMoreCommentsButton: {
    alignItems: 'center',
    paddingVertical: 12
  },
  replyingToBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 4,
    paddingTop: 8
  },
  replyingToText: {
    color: '#cbd5e1',
    fontSize: 12
  },
  noCommentsText: {
    color: '#64748b',
    textAlign: 'center',
    marginVertical: 24
  },
  addCommentBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingTop: 10,
    borderTopWidth: 1,
    borderTopColor: '#1e2438'
  },
  commentInput: {
    flex: 1,
    backgroundColor: '#1e2438',
    borderRadius: 20,
    paddingHorizontal: 16,
    paddingVertical: 8,
    color: '#fff',
    fontSize: 14
  },
  postButton: {
    marginLeft: 10,
    backgroundColor: '#ec4899',
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 20
  },
  postButtonText: {
    color: '#fff',
    fontWeight: '700',
    fontSize: 13
  },
  pickerModalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.75)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24
  },
  pickerModalCard: {
    backgroundColor: '#121524',
    width: '100%',
    maxWidth: 380,
    borderRadius: 20,
    padding: 20,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.08)'
  },
  uploadCardHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 18
  },
  uploadCardTitle: {
    color: '#fff',
    fontSize: 17,
    fontWeight: '800'
  },
  pickerOptionsRow: {
    flexDirection: 'row',
    gap: 12
  },
  pickerOptionBtn: {
    flex: 1,
    backgroundColor: '#181b2c',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
    paddingVertical: 18,
    paddingHorizontal: 10,
    alignItems: 'center',
    justifyContent: 'center'
  },
  pickerOptionText: {
    color: '#f8fafc',
    fontSize: 13,
    fontWeight: '700',
    marginTop: 8
  },

  // WhatsApp-Style Fullscreen Story Editor Styles
  storyEditorContainer: {
    flex: 1,
    backgroundColor: '#000000',
    position: 'relative'
  },
  storyUploadOverlay: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 50,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0, 0, 0, 0.82)'
  },
  storyUploadText: {
    marginTop: 14,
    paddingHorizontal: 24,
    color: '#ffffff',
    fontSize: 14,
    fontWeight: '600',
    textAlign: 'center'
  },
  storyVideoStage: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
    justifyContent: 'center'
  },
  storyVideoPreview: {
    width: SCREEN_WIDTH,
    height: SCREEN_HEIGHT,
    backgroundColor: '#000000'
  },
  storyVideoPreviewPortrait: {
    height: SCREEN_WIDTH * (16 / 9)
  },
  storyVideoPreviewSquare: {
    width: Math.min(SCREEN_WIDTH, SCREEN_HEIGHT),
    height: Math.min(SCREEN_WIDTH, SCREEN_HEIGHT)
  },
  storyTopBar: {
    position: 'absolute',
    top: 48,
    left: 16,
    right: 16,
    zIndex: 30,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center'
  },
  storyTopActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10
  },
  storyIconBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: 'rgba(0, 0, 0, 0.55)',
    justifyContent: 'center',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.15)'
  },
  storyPillBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(0, 0, 0, 0.55)',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.15)'
  },
  cropModeBadge: {
    color: '#ffffff',
    fontSize: 12,
    fontWeight: '700'
  },
  storyTrimmerPositioner: {
    position: 'absolute',
    top: 96,
    left: 0,
    right: 0,
    zIndex: 25
  },
  audioEditorControls: {
    position: 'absolute',
    top: 198,
    left: 0,
    right: 0,
    zIndex: 25
  },
  audioLoadingCard: {
    minHeight: 54,
    marginHorizontal: 18,
    paddingHorizontal: 12,
    borderRadius: 14,
    backgroundColor: 'rgba(10, 12, 20, 0.88)',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8
  },
  audioLoadingText: {
    color: '#cbd5e1',
    fontSize: 11
  },
  mixPreviewButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'center',
    gap: 7,
    marginTop: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 18,
    backgroundColor: 'rgba(190, 24, 93, 0.92)'
  },
  mixPreviewButtonText: {
    color: '#ffffff',
    fontSize: 12,
    fontWeight: '700'
  },
  storyTrimmerLoading: {
    minHeight: 74,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    marginHorizontal: 16,
    borderRadius: 10,
    backgroundColor: 'rgba(18, 21, 36, 0.82)'
  },
  storyTrimmerLoadingText: {
    color: '#ffffff',
    fontSize: 13,
    fontWeight: '600'
  },
  storyTrimmerLoadingError: {
    flex: 1,
    color: '#fecaca',
    fontSize: 12,
    fontWeight: '600'
  },
  publishSuccessBackdrop: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 28,
    backgroundColor: 'rgba(3, 7, 18, 0.78)'
  },
  publishSuccessCard: {
    width: '100%',
    maxWidth: 360,
    alignItems: 'center',
    paddingHorizontal: 24,
    paddingVertical: 30,
    borderRadius: 26,
    backgroundColor: '#111827',
    borderWidth: 1,
    borderColor: 'rgba(52, 211, 153, 0.26)'
  },
  publishSuccessIcon: {
    width: 68,
    height: 68,
    borderRadius: 34,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(16, 185, 129, 0.14)',
    borderWidth: 1,
    borderColor: 'rgba(52, 211, 153, 0.28)',
    marginBottom: 18
  },
  publishSuccessEyebrow: {
    color: '#6ee7b7',
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 1.4
  },
  publishSuccessTitle: {
    color: '#f8fafc',
    fontSize: 23,
    fontWeight: '800',
    marginTop: 8
  },
  publishSuccessMessage: {
    color: '#94a3b8',
    fontSize: 13,
    lineHeight: 20,
    textAlign: 'center',
    marginTop: 9
  },
  publishSuccessButton: {
    width: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 9,
    paddingVertical: 14,
    marginTop: 24,
    borderRadius: 15,
    backgroundColor: '#059669'
  },
  publishSuccessButtonText: {
    color: '#ffffff',
    fontSize: 14,
    fontWeight: '800'
  },
  storyBottomKeyboard: {
    position: 'absolute',
    bottom: 24,
    left: 14,
    right: 14,
    zIndex: 30
  },
  storyCaptionKeyboardLift: {
    marginBottom: 46
  },
  personaTagContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 8,
    gap: 8
  },
  audioModeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 5,
    marginBottom: 8,
    padding: 4,
    borderRadius: 18,
    backgroundColor: 'rgba(0, 0, 0, 0.72)'
  },
  audioModeButton: {
    minWidth: 54,
    alignItems: 'center',
    paddingHorizontal: 9,
    paddingVertical: 6,
    borderRadius: 14
  },
  audioModeButtonSelected: {
    backgroundColor: '#be185d'
  },
  audioModeButtonDisabled: {
    opacity: 0.4
  },
  audioModeButtonText: {
    color: '#cbd5e1',
    fontSize: 10,
    fontWeight: '700'
  },
  audioModeButtonTextSelected: {
    color: '#ffffff'
  },
  personaTagPill: {
    backgroundColor: 'rgba(0, 0, 0, 0.65)',
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.15)'
  },
  personaTagText: {
    color: '#cbd5e1',
    fontSize: 12,
    fontWeight: '600'
  },
  audioPillActive: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(0, 0, 0, 0.65)',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: 'rgba(244, 114, 182, 0.3)',
    maxWidth: 160
  },
  audioPillActiveText: {
    color: '#f472b6',
    fontSize: 11,
    fontWeight: '600',
    marginLeft: 4
  },
  storyBottomBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10
  },
  captionInputPill: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(18, 21, 36, 0.92)',
    borderRadius: 25,
    paddingHorizontal: 16,
    paddingVertical: Platform.OS === 'ios' ? 12 : 6,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.12)'
  },
  storyTextInput: {
    flex: 1,
    color: '#ffffff',
    fontSize: 14,
    maxHeight: 80
  },
  whatsappSendBtn: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: '#ec4899',
    justifyContent: 'center',
    alignItems: 'center',
    shadowColor: '#ec4899',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.4,
    shadowRadius: 8,
    elevation: 6
  },
  centerPlayOverlay: {
    position: 'absolute',
    left: 0,
    right: 0,
    height: 82,
    alignItems: 'center',
    justifyContent: 'center'
  },
  playIconCircle: {
    width: 82,
    height: 82,
    borderRadius: 41,
    backgroundColor: 'rgba(15,23,42,0.72)',
    justifyContent: 'center',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.5)'
  },
  appendReelsRetryWrap: {
    paddingVertical: 18,
    alignItems: 'center'
  },
  appendReelsRetryButton: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 18,
    backgroundColor: 'rgba(244, 114, 182, 0.16)',
    borderWidth: 1,
    borderColor: 'rgba(244, 114, 182, 0.4)'
  },
  appendReelsRetryText: {
    color: '#f9a8d4',
    fontSize: 12,
    fontWeight: '700'
  }
});
