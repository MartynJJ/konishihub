// 3D viewer, loaded only when a model is opened.
import { AmbientLight, Box3, DirectionalLight, Mesh, MeshStandardMaterial, PerspectiveCamera, Scene, Vector3, WebGLRenderer } from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';

export async function show(container, data, type) {
  const model = type === 'model/stl'
    ? new Mesh(new STLLoader().parse(data), new MeshStandardMaterial({ color: 0x8899aa }))
    : (await new GLTFLoader().parseAsync(data, '')).scene;
  const size = Math.min(container.clientWidth || 360, 640);
  const renderer = new WebGLRenderer({ antialias: true, alpha: true });
  renderer.setSize(size, size);
  const scene = new Scene();
  const light = new DirectionalLight(0xffffff, 2);
  light.position.set(1, 2, 3);
  scene.add(model, light, new AmbientLight(0xffffff, 1));

  const box = new Box3().setFromObject(model);
  const centre = box.getCenter(new Vector3());
  const span = box.getSize(new Vector3()).length() || 1;
  const camera = new PerspectiveCamera(45, 1, span / 100, span * 100);
  camera.position.copy(centre).add(new Vector3(span, span * 0.6, span));
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.copy(centre);
  controls.update();
  const draw = () => renderer.render(scene, camera);
  controls.addEventListener('change', draw);
  container.replaceChildren(renderer.domElement);
  draw();
}
