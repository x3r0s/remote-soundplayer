import { useEffect, useState } from 'react'
import {
  View,
  Text,
  FlatList,
  TouchableOpacity,
  ActivityIndicator,
  Alert,
} from 'react-native'
import Slider from '@react-native-community/slider'
import { router } from 'expo-router'
import { SafeAreaView } from 'react-native-safe-area-context'
import { Ionicons } from '@expo/vector-icons'
import * as DocumentPicker from 'expo-document-picker'
import { File as ExpoFile } from 'expo-file-system'
import { Buffer } from 'buffer'
import { tcpClient } from '../../src/services/TcpClientService'
import { useControllerStore } from '../../src/stores/controllerStore'
import { AppMessage, FileInfo } from '../../src/protocol/messages'
import { generateId } from '../../src/utils/uuid'
import { FILE_PORT } from '../../src/services/TcpServerService'

export default function PlayerScreen() {
  const selectedDevice = useControllerStore((s) => s.selectedDevice)
  const connectionStatus = useControllerStore((s) => s.connectionStatus)
  const serverFiles = useControllerStore((s) => s.serverFiles)
  const playbackState = useControllerStore((s) => s.serverPlaybackState)
  const {
    setConnectionStatus,
    setServerFiles,
    setServerPlaybackState,
    reset: resetStore,
  } = useControllerStore()

  // 슬라이더 조작 중 실시간 표시를 위한 로컬 상태
  const [localVolume, setLocalVolume] = useState<number | null>(null)
  // 서버 절약 모드 상태
  const [isPowerSaving, setIsPowerSaving] = useState(false)
  // 업로드 상태
  const [isUploading, setIsUploading] = useState(false)
  const [uploadProgress, setUploadProgress] = useState(0)
  // 전송 완료 후 서버 저장 대기 상태
  const [isSaving, setIsSaving] = useState(false)

  const isConnected = connectionStatus === 'connected'

  // ---- 메시지 핸들러 등록 ----

  useEffect(() => {
    if (!selectedDevice) {
      router.replace('/controller')
      return
    }

    tcpClient.setMessageHandler((msg: AppMessage) => {
      switch (msg.type) {
        case 'FILE_LIST':
          setServerFiles(msg.files)
          break
        case 'PLAYBACK_STATE':
          setServerPlaybackState(msg.state)
          break
        case 'POWER_SAVING_STATE':
          setIsPowerSaving(msg.enabled)
          break
        case 'UPLOAD_COMPLETE':
          setIsUploading(false)
          setIsSaving(false)
          setUploadProgress(0)
          if (!msg.success) {
            Alert.alert('업로드 실패', msg.error ?? '알 수 없는 오류')
          }
          break
        default:
          break
      }
    })

    return () => {
      tcpClient.disconnect()
      resetStore()
    }
  }, [selectedDevice])

  // ---- 제어 명령 ----

  const sendPlay = (fileId: string) => {
    tcpClient.send({ type: 'PLAY', id: generateId(), timestamp: Date.now(), fileId })
  }

  const sendPause = () => {
    tcpClient.send({ type: 'PAUSE', id: generateId(), timestamp: Date.now() })
  }

  const sendStop = () => {
    tcpClient.send({ type: 'STOP', id: generateId(), timestamp: Date.now() })
  }

  const sendVolume = (volume: number) => {
    tcpClient.send({
      type: 'SET_VOLUME',
      id: generateId(),
      timestamp: Date.now(),
      volume,
    })
    setLocalVolume(null) // 전송 후 로컬 상태 초기화
  }

  const sendLoop = (loop: boolean) => {
    tcpClient.send({
      type: 'SET_LOOP',
      id: generateId(),
      timestamp: Date.now(),
      loop,
    })
  }

  const sendPowerSaving = (enabled: boolean) => {
    tcpClient.send({
      type: 'SET_POWER_SAVING',
      id: generateId(),
      timestamp: Date.now(),
      enabled,
    })
  }

  const sendDeleteFile = (file: FileInfo) => {
    Alert.alert('파일 삭제', `"${file.name}"을 서버에서 삭제할까요?`, [
      { text: '취소', style: 'cancel' },
      {
        text: '삭제',
        style: 'destructive',
        onPress: () => {
          tcpClient.send({
            type: 'DELETE_FILE',
            id: generateId(),
            timestamp: Date.now(),
            fileId: file.id,
          })
        },
      },
    ])
  }

  // ---- 파일 업로드 ----

  const handleUploadFile = async () => {
    if (!selectedDevice) return

    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: 'audio/*',
        copyToCacheDirectory: true,
      })

      if (result.canceled || !result.assets?.[0]) return

      const asset = result.assets[0]
      const fileName = asset.name
      const fileSize = asset.size ?? 0

      setIsUploading(true)
      setUploadProgress(0)
      setIsSaving(false)

      // TCP로 서버에 업로드 (청크 기반)
      tcpClient.uploadFile(
        selectedDevice.address,
        FILE_PORT,
        asset.uri,
        fileName,
        fileSize,
        (sent, total) => {
          setUploadProgress(Math.round((sent / total) * 100))
        },
        (success, error) => {
          if (!success) {
            setIsUploading(false)
            setIsSaving(false)
            setUploadProgress(0)
            Alert.alert('업로드 실패', error ?? '알 수 없는 오류')
          } else {
            // 전송 완료 → 서버가 저장 중 (UPLOAD_COMPLETE 메시지 대기)
            setIsUploading(false)
            setIsSaving(true)
          }
        }
      )
    } catch (e) {
      setIsUploading(false)
      setIsSaving(false)
      setUploadProgress(0)
      console.error('Upload error:', e)
      Alert.alert('오류', `파일 업로드 실패: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  // ---- 렌더링 ----

  const isPlaying = playbackState?.status === 'playing'
  const isPaused = playbackState?.status === 'paused'
  const currentFileId = playbackState?.currentFileId
  const volume = playbackState?.volume ?? 0.8
  const loop = playbackState?.loop ?? true
  const currentFile = serverFiles.find((f) => f.id === currentFileId)

  // 슬라이더 조작 중이면 로컬 값, 아니면 서버 값 표시
  const displayVolume = localVolume !== null ? localVolume : volume

  if (!isConnected) {
    return (
      <SafeAreaView className="flex-1 bg-black items-center justify-center">
        <ActivityIndicator color="#fff" size="large" />
        <Text className="text-neutral-500 mt-4">연결 중...</Text>
      </SafeAreaView>
    )
  }

  return (
    <SafeAreaView className="flex-1 bg-black" edges={['bottom']}>
      <View className="flex-1 px-4 pt-4">
        {/* 연결 정보 */}
        <View className="flex-row items-center justify-between mb-5">
          <View className="flex-row items-center gap-2">
            <View className="w-2 h-2 rounded-full bg-white" />
            <Text className="text-neutral-300 text-sm font-medium">
              {selectedDevice?.name ?? '연결됨'}
            </Text>
            <Text className="text-neutral-700 text-xs">({selectedDevice?.address})</Text>
          </View>
          <TouchableOpacity
            onPress={() => sendPowerSaving(!isPowerSaving)}
            className={`flex-row items-center gap-1 rounded-lg px-2.5 py-1.5 active:opacity-70 ${isPowerSaving
              ? 'bg-white'
              : 'bg-neutral-900 border border-neutral-800'
              }`}
          >
            <Ionicons
              name="moon-outline"
              size={13}
              color={isPowerSaving ? '#000' : '#a3a3a3'}
            />
            <Text
              className={`text-xs ${isPowerSaving ? 'text-black' : 'text-neutral-400'}`}
            >
              절약
            </Text>
          </TouchableOpacity>
        </View>

        {/* 현재 재생 / 컨트롤 */}
        <View className="bg-neutral-900 border border-neutral-800 rounded-2xl p-5 mb-5">
          {/* 파일명 */}
          <Text className="text-neutral-500 text-xs tracking-wide uppercase mb-1">
            현재 선택
          </Text>
          <Text className="text-white font-semibold text-base mb-5" numberOfLines={1}>
            {currentFile ? currentFile.name : '선택된 파일 없음'}
          </Text>

          {/* 재생 컨트롤 버튼 */}
          <View className="flex-row items-center justify-center gap-5 mb-5">
            {/* 정지 */}
            <TouchableOpacity
              onPress={sendStop}
              disabled={!currentFileId}
              className="w-12 h-12 rounded-full bg-neutral-800 border border-neutral-700 items-center justify-center active:opacity-70 disabled:opacity-30"
            >
              <Ionicons name="stop" size={18} color="#fff" />
            </TouchableOpacity>

            {/* 재생/일시정지 */}
            <TouchableOpacity
              onPress={isPlaying ? sendPause : () => currentFileId && sendPlay(currentFileId)}
              disabled={!currentFileId}
              className="w-16 h-16 rounded-full bg-white items-center justify-center active:opacity-80 disabled:opacity-30"
            >
              <Ionicons
                name={isPlaying ? 'pause' : 'play'}
                size={28}
                color="#000"
                style={isPlaying ? undefined : { marginLeft: 3 }}
              />
            </TouchableOpacity>

            {/* 반복 */}
            <TouchableOpacity
              onPress={() => sendLoop(!loop)}
              className={`w-12 h-12 rounded-full items-center justify-center border ${loop
                ? 'bg-white border-white'
                : 'bg-neutral-800 border-neutral-700'
                } active:opacity-70`}
            >
              <Ionicons
                name="repeat"
                size={18}
                color={loop ? '#000' : '#a3a3a3'}
              />
            </TouchableOpacity>
          </View>

          {/* 볼륨 슬라이더 */}
          <View className="flex-row items-center gap-3">
            <Ionicons name="volume-low" size={18} color="#525252" />
            <Slider
              style={{ flex: 1, height: 40 }}
              minimumValue={0}
              maximumValue={1}
              step={0.01}
              value={volume}
              onValueChange={setLocalVolume}
              onSlidingComplete={sendVolume}
              minimumTrackTintColor="#ffffff"
              maximumTrackTintColor="#262626"
              thumbTintColor="#ffffff"
            />
            <Ionicons name="volume-high" size={18} color="#525252" />
            <Text className="text-neutral-400 text-xs w-10 text-right font-mono">
              {Math.round(displayVolume * 100)}%
            </Text>
          </View>
        </View>

        {/* 파일 업로드 진행률 */}
        {isUploading && (
          <View className="bg-neutral-900 border border-neutral-800 rounded-2xl p-4 mb-5">
            <View className="flex-row justify-between items-center mb-3">
              <View className="flex-row items-center gap-2">
                <Ionicons name="cloud-upload" size={18} color="#fff" />
                <Text className="text-white font-medium text-sm">파일 전송 중...</Text>
              </View>
              <Text className="text-white font-mono text-sm">{uploadProgress}%</Text>
            </View>
            <View className="h-2 bg-neutral-800 rounded-full overflow-hidden">
              <View
                className="h-full bg-white rounded-full"
                style={{ width: `${uploadProgress}%` }}
              />
            </View>
          </View>
        )}

        {/* 서버 저장 대기 */}
        {isSaving && (
          <View className="bg-neutral-900 border border-neutral-800 rounded-2xl p-4 mb-5">
            <View className="flex-row items-center gap-3">
              <ActivityIndicator size="small" color="#fff" />
              <Text className="text-white font-medium text-sm">서버 저장 중...</Text>
            </View>
          </View>
        )}

        {/* 파일 목록 헤더 */}
        <View className="flex-row items-center justify-between mb-2">
          <Text className="text-neutral-500 text-xs font-medium tracking-wide uppercase">
            파일 목록 ({serverFiles.length})
          </Text>
          <TouchableOpacity
            onPress={handleUploadFile}
            disabled={isUploading || isSaving}
            className="flex-row items-center gap-1 bg-white rounded-lg px-3 py-1.5 active:opacity-80 disabled:opacity-50"
          >
            {isUploading ? (
              <>
                <ActivityIndicator size="small" color="#000" />
                <Text className="text-black text-sm font-medium">전송 중</Text>
              </>
            ) : isSaving ? (
              <>
                <ActivityIndicator size="small" color="#000" />
                <Text className="text-black text-sm font-medium">저장 중</Text>
              </>
            ) : (
              <>
                <Ionicons name="cloud-upload-outline" size={16} color="#000" />
                <Text className="text-black text-sm font-medium">파일 업로드</Text>
              </>
            )}
          </TouchableOpacity>
        </View>

        {/* 파일 목록 */}
        {serverFiles.length === 0 ? (
          <View className="flex-1 items-center justify-center">
            <Ionicons name="folder-open-outline" size={40} color="#262626" />
            <Text className="text-neutral-600 text-sm mt-3 text-center leading-5">
              파일이 없습니다{'\n'}파일 업로드를 눌러 MP3를 추가하세요
            </Text>
          </View>
        ) : (
          <FlatList
            data={serverFiles}
            keyExtractor={(item) => item.id}
            renderItem={({ item }) => {
              const isCurrent = item.id === currentFileId
              const isActive = isCurrent && isPlaying
              return (
                <View
                  className={`rounded-xl p-3.5 flex-row items-center ${isCurrent
                    ? 'bg-white/5 border border-neutral-700'
                    : ''
                    }`}
                >
                  {/* 재생 버튼 */}
                  <TouchableOpacity
                    onPress={() => sendPlay(item.id)}
                    className="flex-row items-center flex-1 active:opacity-70"
                  >
                    <View className={`w-8 h-8 rounded-lg items-center justify-center mr-3 ${isActive ? 'bg-white' : 'bg-neutral-800'
                      }`}>
                      <Ionicons
                        name={isActive ? 'musical-notes' : 'musical-note'}
                        size={16}
                        color={isActive ? '#000' : '#525252'}
                      />
                    </View>
                    <View className="flex-1">
                      <Text
                        className={`font-medium text-sm ${isCurrent ? 'text-white' : 'text-neutral-300'
                          }`}
                        numberOfLines={1}
                      >
                        {item.name}
                      </Text>
                      {isCurrent && (
                        <Text className="text-neutral-500 text-xs mt-0.5">
                          {isPlaying ? '재생 중' : isPaused ? '일시정지' : '선택됨'}
                        </Text>
                      )}
                    </View>
                  </TouchableOpacity>

                  {/* 삭제 버튼 */}
                  <TouchableOpacity
                    onPress={() => sendDeleteFile(item)}
                    className="ml-2 p-2 rounded-lg active:opacity-70"
                  >
                    <Ionicons name="trash-outline" size={16} color="#525252" />
                  </TouchableOpacity>
                </View>
              )
            }}
            ItemSeparatorComponent={() => <View className="h-1" />}
            contentContainerStyle={{ paddingBottom: 16 }}
          />
        )}
      </View>
    </SafeAreaView>
  )
}
