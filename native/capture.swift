// pi-voice-capture — warm CoreAudio capture helper for pi voice dictation.
//
// Creates and initializes an AUHAL input unit once, then sits idle. On the
// "start" command it calls AudioOutputUnitStart (~10-20 ms to first PCM when
// warm with the default AirPods device, versus ~200-240 ms for a cold
// ffmpeg/AVFoundation open; exact numbers depend on the device) and writes raw
// 16 kHz mono s16le PCM to stdout. "stop" stops the unit but keeps it
// initialized for the next press.
//
// stdin  (one command per line): start | stop | quit
// stdout: raw PCM while started
// stderr: status lines: READY, STARTED, STOPPED, ERROR <message>

import AudioToolbox
import CoreAudio
import Foundation

let sampleRate = 16000.0
let maxFrames: UInt32 = 512

final class State {
  var unit: AudioUnit?
  var converter: AudioConverterRef?
  var device: AudioDeviceID = kAudioObjectUnknown
  var originalBufferSize: UInt32?
  var pending = Data()
}

final class ConverterInput {
  let data: Data
  var consumed = 0
  init(_ data: Data) { self.data = data }
}

let state = State()
let outputQueue = DispatchQueue(label: "pi-voice-capture.pcm")

func makeFormat(_ rate: Float64) -> AudioStreamBasicDescription {
  AudioStreamBasicDescription(
    mSampleRate: rate,
    mFormatID: kAudioFormatLinearPCM,
    mFormatFlags: kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked,
    mBytesPerPacket: 2,
    mFramesPerPacket: 1,
    mBytesPerFrame: 2,
    mChannelsPerFrame: 1,
    mBitsPerChannel: 16,
    mReserved: 0)
}

let converterInputProc: AudioConverterComplexInputDataProc = { _, ioNumberDataPackets, ioData, _, inUserData in
  guard let inUserData else { return OSStatus(paramErr) }
  let input = Unmanaged<ConverterInput>.fromOpaque(inUserData).takeUnretainedValue()
  let totalFrames = input.data.count / 2
  let remaining = totalFrames - input.consumed
  if remaining <= 0 {
    ioNumberDataPackets.pointee = 0
    ioData.pointee.mBuffers.mData = nil
    ioData.pointee.mBuffers.mDataByteSize = 0
    return noErr
  }
  let take = min(Int(ioNumberDataPackets.pointee), remaining)
  ioNumberDataPackets.pointee = UInt32(take)
  input.data.withUnsafeBytes { raw in
    let base = raw.baseAddress!.advanced(by: input.consumed * 2)
    ioData.pointee.mBuffers.mData = UnsafeMutableRawPointer(mutating: base)
  }
  ioData.pointee.mBuffers.mDataByteSize = UInt32(take * 2)
  ioData.pointee.mBuffers.mNumberChannels = 1
  input.consumed += take
  return noErr
}

func processChunk(_ chunk: Data) {
  // Runs on outputQueue only.
  state.pending.append(chunk)
  guard let converter = state.converter else { return }
  let outCapacity = 8192
  while !state.pending.isEmpty {
    let input = ConverterInput(state.pending)
    var output = [Int16](repeating: 0, count: outCapacity)
    var produced: UInt32 = UInt32(outCapacity)
    var status = noErr
    output.withUnsafeMutableBytes { outRaw in
      var abl = AudioBufferList()
      abl.mNumberBuffers = 1
      abl.mBuffers.mNumberChannels = 1
      abl.mBuffers.mDataByteSize = UInt32(outRaw.count)
      abl.mBuffers.mData = outRaw.baseAddress
      status = AudioConverterFillComplexBuffer(
        converter,
        converterInputProc,
        Unmanaged.passUnretained(input).toOpaque(),
        &produced,
        &abl,
        nil)
      if status == noErr, produced > 0 {
        let bytes = Int(produced) * 2
        FileHandle.standardOutput.write(Data(bytes: outRaw.baseAddress!, count: bytes))
      }
    }
    let consumed = input.consumed * 2
    if consumed > 0 {
      state.pending.removeFirst(consumed)
    }
    if status != noErr || (produced == 0 && consumed == 0) {
      break
    }
    if consumed == 0 {
      break
    }
  }
}

func writeStatus(_ line: String) {
  if let data = "\(line)\n".data(using: .utf8) {
    FileHandle.standardError.write(data)
  }
}

func deviceName(_ id: AudioDeviceID) -> String? {
  var addr = AudioObjectPropertyAddress(
    mSelector: kAudioObjectPropertyName,
    mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain)
  var name: Unmanaged<CFString>?
  var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
  let status = withUnsafeMutablePointer(to: &name) { ptr in
    AudioObjectGetPropertyData(id, &addr, 0, nil, &size, ptr)
  }
  guard status == noErr, let cf = name?.takeRetainedValue() else { return nil }
  return cf as String
}

func hasInputStreams(_ id: AudioDeviceID) -> Bool {
  var addr = AudioObjectPropertyAddress(
    mSelector: kAudioDevicePropertyStreams,
    mScope: kAudioDevicePropertyScopeInput,
    mElement: kAudioObjectPropertyElementMain)
  var size: UInt32 = 0
  guard AudioObjectGetPropertyDataSize(id, &addr, 0, nil, &size) == noErr else { return false }
  return size > 0
}

func allDeviceIDs() -> [AudioDeviceID] {
  var addr = AudioObjectPropertyAddress(
    mSelector: kAudioHardwarePropertyDevices,
    mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain)
  var size: UInt32 = 0
  guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size) == noErr else { return [] }
  let count = Int(size) / MemoryLayout<AudioDeviceID>.size
  var ids = [AudioDeviceID](repeating: 0, count: count)
  var used = size
  let status = ids.withUnsafeMutableBufferPointer { buf in
    AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &used, buf.baseAddress!)
  }
  return status == noErr ? ids : []
}

func defaultInputDevice() -> AudioDeviceID {
  var dev = AudioDeviceID(kAudioObjectUnknown)
  var addr = AudioObjectPropertyAddress(
    mSelector: kAudioHardwarePropertyDefaultInputDevice,
    mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain)
  var size = UInt32(MemoryLayout<AudioDeviceID>.size)
  AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &dev)
  return dev
}

func findInputDevice(matching wanted: String?) -> AudioDeviceID {
  if let wanted, !wanted.isEmpty {
    let needle = wanted.lowercased()
    for id in allDeviceIDs() where hasInputStreams(id) {
      if let name = deviceName(id), name.lowercased().contains(needle) {
        return id
      }
    }
  }
  return defaultInputDevice()
}

let inputCallback: AURenderCallback = { refCon, ioActionFlags, inTimeStamp, inBusNumber, inNumberFrames, _ in
  let state = Unmanaged<State>.fromOpaque(refCon).takeUnretainedValue()
  guard let unit = state.unit else { return noErr }
  let byteCount = Int(inNumberFrames) * Int(MemoryLayout<Int16>.size)
  let raw = UnsafeMutableRawPointer.allocate(byteCount: byteCount, alignment: MemoryLayout<Int16>.alignment)
  defer { raw.deallocate() }
  let abl = AudioBufferList.allocate(maximumBuffers: 1)
  abl[0].mNumberChannels = 1
  abl[0].mDataByteSize = UInt32(byteCount)
  abl[0].mData = raw
  let status = AudioUnitRender(unit, ioActionFlags, inTimeStamp, inBusNumber, inNumberFrames, abl.unsafeMutablePointer)
  if status != noErr || abl[0].mDataByteSize == 0 { return status }
  let data = Data(bytes: raw, count: Int(abl[0].mDataByteSize))
  outputQueue.async {
    processChunk(data)
  }
  return noErr
}

func setupUnit(device: AudioDeviceID) -> OSStatus {
  var desc = AudioComponentDescription(
    componentType: kAudioUnitType_Output,
    componentSubType: kAudioUnitSubType_HALOutput,
    componentManufacturer: kAudioUnitManufacturer_Apple,
    componentFlags: 0,
    componentFlagsMask: 0)
  guard let component = AudioComponentFindNext(nil, &desc) else { return -1 }
  var unit: AudioUnit?
  var status = AudioComponentInstanceNew(component, &unit)
  guard status == noErr, let au = unit else { return status }

  var enable: UInt32 = 1
  var disable: UInt32 = 0
  status = AudioUnitSetProperty(au, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Input, 1, &enable, UInt32(MemoryLayout<UInt32>.size))
  if status == noErr {
    status = AudioUnitSetProperty(au, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Output, 0, &disable, UInt32(MemoryLayout<UInt32>.size))
  }
  var dev = device
  if status == noErr {
    status = AudioUnitSetProperty(au, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &dev, UInt32(MemoryLayout<AudioDeviceID>.size))
  }
  if status == noErr {
    state.device = device
    // A large device IO buffer (480 frames @ 24 kHz AirPods, 512 @ 44.1 kHz
    // built-in mic) delays the first capture callback by 10-20 ms. Shrink it
    // while the helper owns the device; restore it on quit.
    var bufAddr = AudioObjectPropertyAddress(
      mSelector: kAudioDevicePropertyBufferFrameSize,
      mScope: kAudioObjectPropertyScopeInput,
      mElement: kAudioObjectPropertyElementMain)
    var bufSize: UInt32 = 0
    var bufSizeLen = UInt32(MemoryLayout<UInt32>.size)
    var readAddr = bufAddr
    if AudioObjectGetPropertyData(device, &readAddr, 0, nil, &bufSizeLen, &bufSize) != noErr {
      readAddr = bufAddr
      readAddr.mScope = kAudioObjectPropertyScopeGlobal
      if AudioObjectGetPropertyData(device, &readAddr, 0, nil, &bufSizeLen, &bufSize) != noErr {
        bufSize = 0
      }
    }
    if bufSize > 128 {
      var target: UInt32 = 128
      var setAddr = readAddr
      if AudioObjectSetPropertyData(device, &setAddr, 0, nil, UInt32(MemoryLayout<UInt32>.size), &target) == noErr {
        state.originalBufferSize = bufSize
      }
    }
  }
  var nominalRate: Float64 = 0
  var rateAddr = AudioObjectPropertyAddress(
    mSelector: kAudioDevicePropertyNominalSampleRate,
    mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain)
  var rateSize = UInt32(MemoryLayout<Float64>.size)
  AudioObjectGetPropertyData(dev, &rateAddr, 0, nil, &rateSize, &nominalRate)
  if nominalRate <= 0 { nominalRate = 48000 }
  // AUHAL requires the client format's sample rate to match the device's
  // nominal rate; resample to 16 kHz with an AudioConverter afterwards.
  var format = makeFormat(nominalRate)
  if status == noErr {
    status = AudioUnitSetProperty(au, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Output, 1, &format, UInt32(MemoryLayout<AudioStreamBasicDescription>.size))
  }
  var sourceFormat = makeFormat(nominalRate)
  var targetFormat = makeFormat(sampleRate)
  var converter: AudioConverterRef?
  if status == noErr {
    status = AudioConverterNew(&sourceFormat, &targetFormat, &converter)
  }
  if status == noErr {
    state.converter = converter
  }
  var frames = maxFrames
  if status == noErr {
    status = AudioUnitSetProperty(au, kAudioUnitProperty_MaximumFramesPerSlice, kAudioUnitScope_Global, 0, &frames, UInt32(MemoryLayout<UInt32>.size))
  }
  var callback = AURenderCallbackStruct(inputProc: inputCallback, inputProcRefCon: Unmanaged.passUnretained(state).toOpaque())
  if status == noErr {
    status = AudioUnitSetProperty(au, kAudioOutputUnitProperty_SetInputCallback, kAudioUnitScope_Global, 0, &callback, UInt32(MemoryLayout<AURenderCallbackStruct>.size))
  }
  if status == noErr {
    status = AudioUnitInitialize(au)
  }
  if status == noErr {
    state.unit = au
  } else {
    AudioComponentInstanceDispose(au)
  }
  return status
}

func shutdown() {
  if let converter = state.converter {
    AudioConverterDispose(converter)
    state.converter = nil
  }
  if let unit = state.unit {
    AudioOutputUnitStop(unit)
    AudioUnitUninitialize(unit)
    AudioComponentInstanceDispose(unit)
    state.unit = nil
  }
  if let original = state.originalBufferSize, state.device != kAudioObjectUnknown {
    var bufAddr = AudioObjectPropertyAddress(
      mSelector: kAudioDevicePropertyBufferFrameSize,
      mScope: kAudioObjectPropertyScopeInput,
      mElement: kAudioObjectPropertyElementMain)
    var size = original
    if AudioObjectSetPropertyData(state.device, &bufAddr, 0, nil, UInt32(MemoryLayout<UInt32>.size), &size) != noErr {
      var globalAddr = bufAddr
      globalAddr.mScope = kAudioObjectPropertyScopeGlobal
      AudioObjectSetPropertyData(state.device, &globalAddr, 0, nil, UInt32(MemoryLayout<UInt32>.size), &size)
    }
    state.originalBufferSize = nil
  }
}

var wantedDevice: String?
var args = Array(CommandLine.arguments.dropFirst())
while let arg = args.first {
  args.removeFirst()
  if arg == "--device", let value = args.first {
    wantedDevice = value
    args.removeFirst()
  }
}

let device = findInputDevice(matching: wantedDevice)
if device == kAudioObjectUnknown {
  writeStatus("ERROR no input device")
  exit(1)
}
let setupStatus = setupUnit(device: device)
if setupStatus != noErr {
  writeStatus("ERROR setup failed \(setupStatus)")
  exit(1)
}
writeStatus("READY")

while let line = readLine(strippingNewline: true) {
  switch line.trimmingCharacters(in: .whitespaces).lowercased() {
  case "start":
    guard let unit = state.unit else {
      writeStatus("ERROR no unit")
      continue
    }
    let status = AudioOutputUnitStart(unit)
    writeStatus(status == noErr ? "STARTED" : "ERROR start \(status)")
  case "stop":
    guard let unit = state.unit else {
      writeStatus("ERROR no unit")
      continue
    }
    let status = AudioOutputUnitStop(unit)
    outputQueue.sync {}
    writeStatus(status == noErr ? "STOPPED" : "ERROR stop \(status)")
  case "quit", "":
    shutdown()
    exit(0)
  default:
    writeStatus("ERROR unknown command")
  }
}

shutdown()
