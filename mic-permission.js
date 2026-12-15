const allowButton = document.querySelector('#allowButton');
const title = document.querySelector('#title');
const message = document.querySelector('#message');

allowButton.addEventListener('click', async () => {
  allowButton.disabled = true;
  document.body.classList.remove('failed');
  message.textContent = 'Waiting for Chrome to ask for the microphone…';
  try {
    const permissionStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    permissionStream.getTracks().forEach(track => track.stop());
    const devices = (await navigator.mediaDevices.enumerateDevices()).filter(device => device.kind === 'audioinput');
    const stored = (await chrome.storage.local.get('selectedMicId')).selectedMicId;
    const deviceId = devices.some(device => device.deviceId === stored)
      ? stored
      : (devices.find(device => device.deviceId === 'default') || devices[0])?.deviceId;
    if (deviceId) await chrome.storage.local.set({ selectedMicId: deviceId });
    const recording = (await chrome.storage.local.get('recorderState')).recorderState?.recording;
    if (recording) {
      message.textContent = 'Adding your mic to the recording…';
      const result = await chrome.runtime.sendMessage({ type: 'ENABLE_MIC', deviceId });
      if (!result?.ok) throw new Error(result?.error || 'The recorder could not add the microphone.');
    }
    await chrome.storage.local.set({ micPermissionGranted: true, micAtStart: true });
    document.body.classList.add('success');
    title.textContent = recording ? 'Your mic is in the recording' : 'Your mic is ready';
    message.textContent = recording
      ? 'Go back to Google Meet. Use the recorder to mute or switch it.'
      : 'It joins your next recording. Go back to Google Meet and press Start recording.';
    allowButton.querySelector('span').textContent = 'Done';
    setTimeout(() => window.close(), 1600);
  } catch (error) {
    await chrome.storage.local.set({ micPermissionGranted: false });
    document.body.classList.add('failed');
    message.textContent = `The microphone could not be enabled: ${error.message}`;
    allowButton.disabled = false;
  }
});
