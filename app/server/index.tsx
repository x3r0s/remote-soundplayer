import { useEffect, useCallback, useState } from 'react'
import { Stack } from 'expo-router'
import {
  View,
  Text,
  FlatList,
  TouchableOpacity,
  Pressable,
  Alert,
  ActivityIndicator,
  StyleSheet,
} from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { Ionicons } from '@expo/vector-icons'
import * as Network from 'expo-network'
import * as Device from 'expo-device'
import * as KeepAwake from 'expo-keep-awake'
import { Buffer } from 'buffer'
import { generateId } from '../../src/utils/uuid'
import {
  deleteAudioFile,
  fileExists,
  getAudioFilePath,
  writeAudioFileFromBuffer,
} from '../../src/utils/fileStorage'
import { audioService } from '../../src/services/AudioService'
import { mdnsService } from '../../src/services/MdnsService'
import { tcpServer, FileUploadHeader } from '../../src/services/TcpServerService'
import { useServerStore } from '../../src/stores/serverStore'
import { AppMessage, FileInfo } from '../../src/protocol/messages'

interface IncomingUpload {
  fileName: string
  received: number
  total: number
}

export default function ServerScreen() {
  const [localIp, setLocalIp] = useState<string>('')
  const [isPowerSaving, setIsPowerSaving] = useState(false)
  const [incomingUpload, setIncomingUpload] = useState<IncomingUpload | null>(null)
  const files = useServerStore((s) => s.files)
  const playbackState = useServerStore((s) => s.playbackState)
  const isServerRunning = useServerStore((s) => s.isServerRunning)
  const connectedControllers = useServerStore((s) => s.connectedControllers)
  const {
    setServerRunning,
    setConnectedControllers,
    setPlaybackState,
    addFile,
    removeFile,
    reset: resetStore,
  } = useServerStore()

  // ---- 서버 시작/중지 ----

  useEffect(() => {
    let localIp = ''

    const startServer = async () => {
      // 화면 꺼짐 방지
      KeepAwake.activateKeepAwakeAsync()

      // 오디오 초기화
      await audioService.init()

      // 로컬 IP 주소 가져오기
      const ip = await Network.getIpAddressAsync()
      localIp = ip
      setLocalIp(ip)
      console.log('Server IP:', ip)

      // TCP 서버 시작 (제어 + 파일 수신)
      tcpServer.start(
        handleMessage,
        handleClientConnect,
        handleClientDisconnect,
        handleFileReceived,
        handleFileProgress
      )
      setServerRunning(true)

      // mDNS 서비스 광고
      const deviceName =
        Device.deviceName ?? Device.modelName ?? `Android-${localIp}`
      mdnsService.publishService(deviceName)

      // 이전에 재생 중이던 파일이 있으면 파일 존재 여부 확인
      const store = useServerStore.getState()
      if (store.lastPlayedFileId) {
        const file = store.files.find((f) => f.id === store.lastPlayedFileId)
        if (file) {
          const exists = fileExists(getAudioFilePath(file.id, file.name))
          if (!exists) {
            removeFile(file.id)
          }
        }
      }
    }

    startServer().catch(console.error)

    return () => {
      KeepAwake.deactivateKeepAwake()
      audioService.stop().catch(console.error)
      tcpServer.stop()
      mdnsService.unpublishService()
      resetStore()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ---- 파일 수신 핸들러 (컨트롤러에서 업로드) ----

  const handleFileProgress = useCallback(
    (fileName: string, received: number, total: number) => {
      setIncomingUpload({ fileName, received, total })
    },
    []
  )

  const handleFileReceived = useCallback(
    async (header: FileUploadHeader, data: Buffer) => {
      setIncomingUpload(null)
      try {
        const fileId = generateId()
        const fileName = header.fileName

        // 비동기로 파일 저장 — JS 스레드 블로킹 없음
        await writeAudioFileFromBuffer(fileId, fileName, data)

        const fileInfo: FileInfo = {
          id: fileId,
          name: fileName,
          size: data.length,
          addedAt: Date.now(),
        }

        // 스토어에 추가 & 즉시 브로드캐스트
        useServerStore.getState().addFile(fileInfo)
        broadcastFileList()

        // 업로드 완료 메시지 브로드캐스트
        tcpServer.broadcast({
          type: 'UPLOAD_COMPLETE',
          id: generateId(),
          timestamp: Date.now(),
          fileId,
          fileName,
          success: true,
        })

        console.log(`File received and saved: ${fileName} (${data.length} bytes)`)
      } catch (e) {
        console.error('handleFileReceived error:', e)
        tcpServer.broadcast({
          type: 'UPLOAD_COMPLETE',
          id: generateId(),
          timestamp: Date.now(),
          fileId: '',
          fileName: header.fileName,
          success: false,
          error: e instanceof Error ? e.message : String(e),
        })
      }
    },
    []
  )

  // ---- 메시지 핸들러 ----

  const handleMessage = useCallback(async (clientId: string, msg: AppMessage) => {
    const store = useServerStore.getState()

    switch (msg.type) {
      case 'PING':
        tcpServer.sendTo(clientId, {
          type: 'PONG',
          id: msg.id,
          timestamp: Date.now(),
        })
        break

      case 'GET_FILE_LIST':
        tcpServer.sendTo(clientId, {
          type: 'FILE_LIST',
          id: generateId(),
          timestamp: Date.now(),
          files: store.files,
        })
        break

      case 'PLAY': {
        const file = store.files.find((f) => f.id === msg.fileId)
        if (!file) {
          tcpServer.sendTo(clientId, {
            type: 'ERROR',
            id: generateId(),
            timestamp: Date.now(),
            code: 'FILE_NOT_FOUND',
            message: '파일을 찾을 수 없습니다',
          })
          return
        }
        try {
          const filePath = getAudioFilePath(file.id, file.name)
          store.setLastPlayedFileId(file.id)
          setPlaybackState({ currentFileId: file.id })
          await audioService.play(filePath, store.volume, store.loop)
          broadcastPlaybackState()
        } catch (e) {
          console.error('Play error:', e)
        }
        break
      }

      case 'PAUSE':
        await audioService.pause()
        broadcastPlaybackState()
        break

      case 'STOP':
        await audioService.stop()
        broadcastPlaybackState()
        break

      case 'SET_VOLUME':
        await audioService.setVolume(msg.volume)
        broadcastPlaybackState()
        break

      case 'SET_LOOP':
        await audioService.setLoop(msg.loop)
        broadcastPlaybackState()
        break

      case 'SEEK':
        await audioService.seekTo(msg.positionMs)
        break

      case 'SET_POWER_SAVING':
        setIsPowerSaving(msg.enabled)
        broadcastPowerSavingState(msg.enabled)
        break

      case 'DELETE_FILE': {
        const fileToDelete = store.files.find((f) => f.id === msg.fileId)
        if (fileToDelete) {
          // 재생 중이면 정지
          if (store.playbackState.currentFileId === msg.fileId) {
            await audioService.stop()
            broadcastPlaybackState()
          }
          deleteAudioFile(getAudioFilePath(fileToDelete.id, fileToDelete.name))
          store.removeFile(msg.fileId)
          broadcastFileList()
        }
        break
      }

      default:
        break
    }
  }, [])

  const handleClientConnect = useCallback((clientId: string) => {
    const count = tcpServer.connectedCount
    setConnectedControllers(count)
    console.log('Client connected:', clientId, '(total:', count, ')')

    // 새 클라이언트에게 현재 파일 목록 + 재생 상태 전송
    const store = useServerStore.getState()
    tcpServer.sendTo(clientId, {
      type: 'FILE_LIST',
      id: generateId(),
      timestamp: Date.now(),
      files: store.files,
    })
    tcpServer.sendTo(clientId, {
      type: 'PLAYBACK_STATE',
      id: generateId(),
      timestamp: Date.now(),
      state: store.playbackState,
    })
    tcpServer.sendTo(clientId, {
      type: 'POWER_SAVING_STATE',
      id: generateId(),
      timestamp: Date.now(),
      enabled: isPowerSaving,
    })
  }, [isPowerSaving])

  const handleClientDisconnect = useCallback((clientId: string) => {
    const count = tcpServer.connectedCount
    setConnectedControllers(count)
    console.log('Client disconnected:', clientId, '(total:', count, ')')
  }, [])

  // ---- 헬퍼 ----

  const broadcastPlaybackState = () => {
    const state = useServerStore.getState().playbackState
    tcpServer.broadcast({
      type: 'PLAYBACK_STATE',
      id: generateId(),
      timestamp: Date.now(),
      state,
    })
  }

  const broadcastPowerSavingState = (enabled: boolean) => {
    tcpServer.broadcast({
      type: 'POWER_SAVING_STATE',
      id: generateId(),
      timestamp: Date.now(),
      enabled,
    })
  }

  const broadcastFileList = () => {
    const files = useServerStore.getState().files
    tcpServer.broadcast({
      type: 'FILE_LIST',
      id: generateId(),
      timestamp: Date.now(),
      files,
    })
  }

  // ---- 렌더링 ----

  const statusColor =
    connectedControllers > 0 ? 'bg-white' : 'bg-neutral-600'
  const statusText =
    connectedControllers > 0
      ? `컨트롤러 ${connectedControllers}개 연결됨`
      : '연결 대기 중...'

  const currentFile = files.find((f) => f.id === playbackState.currentFileId)

  return (
    <SafeAreaView className="flex-1 bg-black" edges={['bottom']}>
      <Stack.Screen options={{ headerShown: !isPowerSaving }} />

      {/* 절약 모드 오버레이 */}
      {isPowerSaving && (
        <Pressable
          onPress={() => {
            setIsPowerSaving(false)
            broadcastPowerSavingState(false)
          }}
          style={StyleSheet.absoluteFill}
          className="bg-black z-50 items-center justify-center"
        >
          <Text className="text-neutral-800 text-sm">화면을 터치하면 돌아갑니다</Text>
        </Pressable>
      )}

      {/* 상태 바 */}
      <View className="mx-4 mt-4 rounded-2xl bg-neutral-900 border border-neutral-800 p-4">
        <View className="flex-row items-center justify-between">
          <View className="flex-row items-center gap-2">
            <View className={`w-2.5 h-2.5 rounded-full ${statusColor}`} />
            <Text className="text-neutral-300 font-medium text-sm">{statusText}</Text>
          </View>
          <View className="flex-row items-center gap-2">
            {!isServerRunning && (
              <ActivityIndicator color="#fff" size="small" />
            )}
            <TouchableOpacity
              onPress={() => setIsPowerSaving(true)}
              className="flex-row items-center gap-1 bg-neutral-800 rounded-lg px-2.5 py-1.5 active:opacity-70"
            >
              <Ionicons name="moon-outline" size={13} color="#a3a3a3" />
              <Text className="text-neutral-400 text-xs">절약</Text>
            </TouchableOpacity>
          </View>
        </View>

        {/* IP 주소 표시 */}
        {localIp ? (
          <Text className="text-neutral-600 text-xs mt-2">
            IP: <Text className="text-neutral-400">{localIp}</Text> · 포트 9876
          </Text>
        ) : null}

        {/* 현재 재생 중인 곡 */}
        {currentFile && (
          <View className="mt-3 pt-3 border-t border-neutral-800">
            <Text className="text-neutral-600 text-xs">현재 재생</Text>
            <Text className="text-white font-medium mt-1" numberOfLines={1}>
              {currentFile.name}
            </Text>
            <View className="flex-row items-center mt-1.5 gap-2">
              <View
                className={`flex-row items-center gap-1 px-2 py-0.5 rounded-full ${playbackState.status === 'playing'
                  ? 'bg-white'
                  : 'bg-neutral-800'
                  }`}
              >
                <Ionicons
                  name={
                    playbackState.status === 'playing'
                      ? 'play'
                      : playbackState.status === 'paused'
                        ? 'pause'
                        : 'stop'
                  }
                  size={10}
                  color={
                    playbackState.status === 'playing' ? '#000' : '#a3a3a3'
                  }
                />
                <Text
                  className={`text-xs ${playbackState.status === 'playing'
                    ? 'text-black'
                    : 'text-neutral-400'
                    }`}
                >
                  {playbackState.status === 'playing'
                    ? '재생 중'
                    : playbackState.status === 'paused'
                      ? '일시정지'
                      : '정지'}
                </Text>
              </View>
              {playbackState.loop && (
                <View className="flex-row items-center gap-0.5">
                  <Ionicons name="repeat" size={12} color="#525252" />
                  <Text className="text-neutral-600 text-xs">반복</Text>
                </View>
              )}
              <Text className="text-neutral-600 text-xs">
                볼륨 {Math.round(playbackState.volume * 100)}%
              </Text>
            </View>
          </View>
        )}
      </View>

      {/* 파일 수신 진행률 */}
      {incomingUpload && (
        <View className="mx-4 mt-3 rounded-2xl bg-neutral-900 border border-neutral-800 p-4">
          <View className="flex-row justify-between items-center mb-3">
            <View className="flex-row items-center gap-2">
              <Ionicons name="cloud-download" size={18} color="#fff" />
              <Text className="text-white font-medium text-sm" numberOfLines={1}>
                {incomingUpload.fileName}
              </Text>
            </View>
            <Text className="text-white font-mono text-sm">
              {Math.round((incomingUpload.received / incomingUpload.total) * 100)}%
            </Text>
          </View>
          <View className="h-2 bg-neutral-800 rounded-full overflow-hidden">
            <View
              className="h-full bg-white rounded-full"
              style={{
                width: `${Math.round((incomingUpload.received / incomingUpload.total) * 100)}%`,
              }}
            />
          </View>
        </View>
      )}

      {/* 파일 목록 */}
      <View className="flex-1 mx-4 mt-4">
        <View className="flex-row items-center justify-between mb-2">
          <Text className="text-neutral-500 text-xs font-medium tracking-wide uppercase">
            저장된 파일 ({files.length})
          </Text>
          <Text className="text-neutral-700 text-xs">
            컨트롤러에서 파일 관리
          </Text>
        </View>

        {files.length === 0 ? (
          <View className="flex-1 items-center justify-center">
            <Ionicons name="folder-open-outline" size={40} color="#262626" />
            <Text className="text-neutral-600 text-sm mt-3 text-center leading-5">
              저장된 파일이 없습니다{'\n'}컨트롤러에서 MP3 파일을 업로드하세요
            </Text>
          </View>
        ) : (
          <FlatList
            data={files}
            keyExtractor={(item) => item.id}
            renderItem={({ item }) => (
              <FileListItem
                file={item}
                isPlaying={playbackState.currentFileId === item.id}
                playbackStatus={
                  playbackState.currentFileId === item.id
                    ? playbackState.status
                    : 'stopped'
                }
              />
            )}
            ItemSeparatorComponent={() => <View className="h-1.5" />}
            contentContainerStyle={{ paddingBottom: 16 }}
          />
        )}
      </View>
    </SafeAreaView>
  )
}

// ---- 파일 항목 컴포넌트 ----

interface FileListItemProps {
  file: FileInfo
  isPlaying: boolean
  playbackStatus: string
}

function FileListItem({ file, isPlaying, playbackStatus }: FileListItemProps) {
  const isActive = isPlaying && playbackStatus === 'playing'

  return (
    <View
      className={`rounded-xl p-4 flex-row items-center ${isActive
        ? 'bg-white/5 border border-neutral-700'
        : 'bg-neutral-900'
        }`}
    >
      <View className={`w-9 h-9 rounded-lg items-center justify-center mr-3 ${isActive ? 'bg-white' : 'bg-neutral-800'
        }`}>
        <Ionicons
          name={isActive ? 'musical-notes' : 'musical-note'}
          size={16}
          color={isActive ? '#000' : '#525252'}
        />
      </View>
      <View className="flex-1">
        <Text
          className={`font-medium ${isActive ? 'text-white' : 'text-neutral-300'}`}
          numberOfLines={1}
        >
          {file.name}
        </Text>
        <Text className="text-neutral-600 text-xs mt-0.5">
          {formatFileSize(file.size)}
        </Text>
      </View>
    </View>
  )
}

function formatFileSize(bytes: number): string {
  if (bytes === 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}
